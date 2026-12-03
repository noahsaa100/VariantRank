import { Prisma, PrismaClient } from '@prisma/client';
import {
  CATEGORY_CONCEPT_MAP,
  CONCEPT_LABELS,
  DOMINANT_CATEGORY_BY_CONCEPT,
  TOP_LEVEL_CATEGORIES,
  type BehaviouralConcept,
  type TopLevelCategory,
} from '../config/behaviouralScoring';
import { GOAL_WEIGHT_MATRICES } from '../config/goalWeightMatrices';
import { GOAL_LABELS, type GoalKey } from '../config/goals';
import type { CtaClassificationAssist, EcommerceAnalysisAssist, GoalMappingAssist } from '../types/aiAssist';
import {
  analyzeEcommercePageWithAi,
  analyzeVisualPageWithAi,
  classifyPrimaryCtaWithAi,
  createAiUsageTracker,
  generateComparisonNarrativeWithAi,
  summarizeAiUsage,
  withAiUsageTracking,
  type AiUsageTracker,
  type VisualPageInventory,
} from './aiAssistService';
import {
  createFallbackFeatures,
  analyzeCtaText,
  extractEcommerceAiContext,
  extractFeaturesFromHtml,
  type CommitmentLevel,
  type CtaAnalysis,
  type ExtractedFeatures,
} from './htmlFeatureExtractor';
import { fetchPageHtml } from './pageFetcher';
import { resolveGoalWithAssist } from './goalAssistService';
import { collectRenderedPage, type RenderedStorageState } from './renderedPageCollector';
import { evaluateCriteriaForPage, type ActiveCriterion, type EvaluatedCriterion } from './criterionEvaluationService';
import { planFullSiteScan } from './siteScanService';
import { CRITERION_GOAL_PROFILES } from '../config/criterionGoalProfiles';

const prisma = new PrismaClient();

type CategoryScores = Record<TopLevelCategory, number>;
type BehaviouralScores = Record<BehaviouralConcept, number>;

type RulePenalty = {
  rule: string;
  penalty: number;
};

interface VariantComputation {
  index: number;
  url: string;
  totalScore: number;
  categoryScores: Record<string, number>;
  rulePenalties: RulePenalty[];
  topDrivers: string[];
  features: ExtractedFeatures;
  criterionResults?: EvaluatedCriterion[];
  pageType?: string;
  siteRootUrl?: string;
}

function readableCardFinding(value: string): string {
  let finding = value.replace(/\s+/g, ' ').replace(/^[-–—•]+\s*/, '').trim();
  const separator = finding.indexOf(': ');
  if (separator > 0) {
    const prefix = finding.slice(0, separator);
    if (prefix.length > 28 || /product title|imagery|availability|price|should|every page/i.test(prefix)) {
      finding = finding.slice(separator + 2).trim();
    }
  }

  const discount = finding.match(/sale evidence includes.*?[“"]([^”"]*%\s*off)[”"]/i);
  if (discount) return `A ${discount[1]} discount is clearly promoted, making the offer easy for shoppers to understand.`;
  const support = finding.match(/(\d+) of \1 support signals were detected:\s*(.+)\.?$/i);
  if (support) return `${support[2].replace(/\band\b/i, 'and')} are all easy to find, giving shoppers stronger reassurance.`;
  if (/breadcrumb navigation is present/i.test(finding)) return 'Breadcrumb navigation helps shoppers understand where they are and move around the store.';
  const images = finding.match(/(\d+) images were detected, supporting a product gallery/i);
  if (images) return `A ${images[1]}-image product gallery gives shoppers a detailed view of the product.`;
  if (/^link labels clearly describe/i.test(finding)) return 'Clear link labels make navigation easier to understand and more accessible.';
  const productTitle = finding.match(/detected product title is [“"](.+?)[”"]/i);
  if (productTitle) return `The product is clearly identified as “${productTitle[1]}”.`;

  return finding.replace(/\.{2,}/g, '.').replace(/\s+([.,;:])/g, '$1');
}

const ALL_CONCEPTS = Object.keys(CONCEPT_LABELS) as BehaviouralConcept[];

function applyAiPurchaseCta(
  features: ExtractedFeatures,
  ecommerceAssist: EcommerceAnalysisAssist | null,
  ecommerceContext: ReturnType<typeof extractEcommerceAiContext> | null,
): ExtractedFeatures {
  const candidate = ecommerceAssist?.primaryPurchaseCta?.trim();
  if (!candidate || !ecommerceContext) return features;

  const lowerCandidate = candidate.toLowerCase();
  const evidenceText = `${ecommerceContext.controls.join(' ')} ${ecommerceContext.visibleText}`.toLowerCase();
  if (!evidenceText.includes(lowerCandidate)) return features;

  const analyzed = analyzeCtaText(candidate);
  const primaryDetail = analyzed.ctaType === 'unknown'
    ? { ...analyzed, ctaType: 'action' as const, commitmentLevel: 'medium' as const }
    : analyzed;
  const existingDetails = features.ctaAnalysis.details.filter(
    (detail) => detail.text.toLowerCase() !== lowerCandidate,
  );
  const details = [primaryDetail, ...existingDetails].slice(0, 12);
  const ctaTexts = details.map((detail) => detail.text);

  return {
    ...features,
    primaryCtaText: candidate,
    ctaCount: details.length,
    ctaAnalysis: {
      ...features.ctaAnalysis,
      ctaTexts,
      details,
      primaryCtaText: candidate,
      primaryVerb: primaryDetail.primaryVerb,
      primaryCtaType: primaryDetail.ctaType,
      primaryCommitmentLevel: primaryDetail.commitmentLevel,
      actionCtaCount: details.filter((detail) => detail.ctaType === 'action').length,
      informationalCtaCount: details.filter((detail) => detail.ctaType === 'informational').length,
      mixedCtaCount: details.filter((detail) => detail.ctaType === 'mixed').length,
    },
  };
}

function withAssistMetadata(
  features: ExtractedFeatures,
  goalAssist: GoalMappingAssist,
  ctaAssist: CtaClassificationAssist | null,
  ecommerceAssist: EcommerceAnalysisAssist | null = null,
): ExtractedFeatures {
  // Preserve how the page was interpreted so stored results remain auditable.
  return {
    ...features,
    aiAssist: {
      goalMapping: goalAssist,
      ...(ctaAssist ? { ctaClassification: ctaAssist } : {}),
      ...(ecommerceAssist ? { ecommerceAnalysis: ecommerceAssist } : {}),
    },
  };
}

function toScore(value: number): number {
  return Math.max(0, Math.min(100, parseFloat(value.toFixed(1))));
}

function getContentDepthScore(wordCount: number, headingCount: number): number {
  const baseScore =
    wordCount >= 1200
      ? 100
      : wordCount >= 600
        ? 85
        : wordCount >= 250
          ? 70
          : wordCount >= 120
            ? 55
            : wordCount >= 60
              ? 40
              : wordCount > 0
                ? 25
                : 0;

  // Long copy needs sufficient structure. Thin heading support reduces depth quality.
  let structureAdjustment = 0;
  if (wordCount >= 600 && headingCount < 3) {
    structureAdjustment = -28;
  } else if (wordCount >= 250 && headingCount < 2) {
    structureAdjustment = -20;
  } else if (wordCount >= 120 && headingCount === 0) {
    structureAdjustment = -12;
  }

  // Shorter pages are not heavily penalized when they are well-structured.
  if (wordCount < 250 && headingCount >= 3) {
    structureAdjustment += 10;
  } else if (wordCount < 120 && headingCount >= 2) {
    structureAdjustment += 12;
  } else if (wordCount < 60 && headingCount >= 1) {
    structureAdjustment += 10;
  }

  return toScore(baseScore + structureAdjustment);
}

function getCommitmentBoost(level: CommitmentLevel): number {
  if (level === 'medium') return 12;
  if (level === 'high') return 9;
  if (level === 'low') return 5;
  return 0;
}

function getGoalSpecificCommitmentAdjustment(goalKey: GoalKey, level: CommitmentLevel): number {
  // Commitment is desirable or risky depending on the stage implied by the goal.
  if (goalKey === 'directPurchase') {
    if (level === 'high') return 8;
    if (level === 'medium') return 4;
    if (level === 'low') return -4;
  }

  if (goalKey === 'contentEngagement') {
    if (level === 'low') return 6;
    if (level === 'medium') return 2;
    if (level === 'high') return -5;
  }

  if (level === 'high') return -3;
  if (level === 'medium') return 4;
  if (level === 'low') return 2;
  return 0;
}

function deriveBehaviouralScores(features: ExtractedFeatures, goalKey: GoalKey): BehaviouralScores {
  if (features.analysisError) {
    // Keep fallback analyses scoreable without fabricating strong behavioural evidence.
    return {
      messageClarity: 8,
      valueCommunication: 8,
      actionOrientation: 8,
      formEfficiency: 8,
      navigationOrientation: 8,
      credibilitySignals: 8,
      supportConfidence: 8,
      technicalReadiness: 8,
      contentDepth: 8,
    };
  }

  const cta = features.ctaAnalysis as CtaAnalysis;
  const ctaDiversity = cta.actionCtaCount + cta.mixedCtaCount + cta.informationalCtaCount;
  const riskCueCount = cta.riskReductionCues.length;
  const pageRiskCueCount = features.pageRiskReductionCues.length;
  const effortCueCount = cta.effortCues.length;
  const responsibilityCueCount = cta.responsibilityCues.length;
  const primaryVerbPresent = Boolean(cta.primaryVerb);
  const primaryType = cta.primaryCtaType;
  const commitmentLevel = cta.primaryCommitmentLevel;
  const ecommerce = features.aiAssist?.ecommerceAnalysis;
  const ecommerceValueAdjustment = ecommerce
    ? Math.round((((ecommerce.scores.offerStrength + ecommerce.scores.merchandisingQuality) / 2) - 50) * 0.12)
    : 0;
  const ecommerceClarityAdjustment = ecommerce
    ? Math.round((ecommerce.scores.purchaseClarity - 50) * 0.12)
    : 0;
  const ecommerceConfidenceAdjustment = ecommerce
    ? Math.round((ecommerce.scores.purchaseConfidence - 50) * 0.12)
    : 0;
  const contentDensity = features.wordCount / Math.max(features.headingCount, 1);

  // More headings per unit of copy usually means faster scanning.
  const contentDensityAdjustment =
    contentDensity <= 30
      ? 5
      : contentDensity <= 65
        ? 0
        : -8;

  // Combine CTA wording, type and commitment before goal weighting.
  const ctaClarityScore: number = (() => {
    if (!primaryVerbPresent) return 20;
    if (primaryType === 'action') return 90;
    if (primaryType === 'mixed') return 60;
    if (primaryType === 'informational') return 30;
    return 20;
  })();

  const messageClarity = toScore(
    (features.titlePresent ? 20 : 0) +
    (features.metaDescriptionPresent ? 15 : 0) +
    (features.h1Count === 1 ? 25 : features.h1Count > 1 ? 15 : 0) +
    Math.min(features.headingCount, 6) * 7 +
    (features.wordCount >= 120 ? 20 : features.wordCount >= 60 ? 10 : 0) +
    (primaryVerbPresent ? 8 : 0) +
    contentDensityAdjustment,
  );

  const valueCommunication = toScore(
    (features.primaryCtaText ? 18 : 0) +
    Math.min(ctaDiversity, 4) * 9 +
    (primaryVerbPresent ? 12 : 0) +
    (primaryType === 'action' ? 12 : primaryType === 'mixed' ? 8 : primaryType === 'informational' ? 5 : 0) +
    Math.min(riskCueCount, 3) * 8 +
    Math.min(pageRiskCueCount, 2) * 4 +
    Math.min(responsibilityCueCount, 2) * 4 +
    (features.wordCount >= 80 ? 15 : 0) +
    (features.testimonialKeywordsPresent ? 10 : 0) +
    (features.faqKeywordsPresent ? 8 : 0) +
    (features.formPresent ? 8 : 0) +
    (features.promotionOfferPresent ? 6 : 0) +
    ecommerceValueAdjustment,
  );

  // Apply only the strongest CTA-intent adjustment.
  const ctaSignalAdjustment: number = (() => {
    if (features.ctaCount === 0) return -20;
    if (!primaryVerbPresent) return -10;
    if (primaryType === 'informational') return -8;
    if (cta.mixedCtaCount > 0 && cta.actionCtaCount === 0) return -5;
    return 0;
  })();

  const actionOrientation = toScore(
    Math.min(cta.actionCtaCount + cta.mixedCtaCount, 5) * 12 +
    Math.min(cta.informationalCtaCount, 3) * 5 +
    Math.round(ctaClarityScore * 0.6) +
    ctaSignalAdjustment +
    getCommitmentBoost(commitmentLevel) +
    getGoalSpecificCommitmentAdjustment(goalKey, commitmentLevel) +
    Math.min(riskCueCount, 2) * 5 +
    Math.min(responsibilityCueCount, 2) * 3 +
    ecommerceClarityAdjustment +
    (features.formPresent ? 20 : 10) +
    (features.formPurpose === 'product'
      ? 12
      : features.formPresent
      ? features.formFieldCount <= 6
        ? 15
        : features.formFieldCount <= 10
          ? 8
          : 2
      : 10),
  );

  // No-form pages are neutral; longer forms add progressive friction.
  const formEfficiencyBase = features.formPurpose === 'product'
    ? features.formFieldCount <= 10
      ? 80
      : 65
    : !features.formPresent
    ? 55
    : features.formFieldCount <= 2
      ? 90
      : features.formFieldCount <= 5
        ? 72
        : features.formFieldCount <= 9
          ? 52
          : 30; // 10+ fields → very low efficiency

  const formEfficiency = toScore(
    formEfficiencyBase +
    (features.ctaCount > 0 ? 10 : 0) +
    (features.navLinkCount > 0 ? 5 : 0) +
    (riskCueCount > 0 ? 5 : 0) +
    (effortCueCount >= 3 ? -12 : effortCueCount === 2 ? -6 : effortCueCount === 1 ? -3 : 0),
  );

  const navigationOrientation = toScore(
    (features.navLinkCount === 0 ? 20 : features.navLinkCount <= 3 ? 55 : features.navLinkCount <= 10 ? 85 : 70) +
    (features.headingCount >= 3 ? 10 : features.headingCount > 0 ? 5 : 0) +
    (features.h1Count === 1 ? 5 : 0),
  );

  const credibilitySignals = toScore(
    (features.httpsPresent ? 25 : 0) +
    (features.testimonialKeywordsPresent ? 20 : 0) +
    (features.contactInfoPresent ? 20 : 0) +
    (features.faqKeywordsPresent ? 10 : 0) +
    (features.titlePresent ? 10 : 0) +
    (features.metaDescriptionPresent ? 10 : 0) +
    (features.formPresent ? 5 : 0) +
    Math.min(riskCueCount, 3) * 4 +
    Math.min(pageRiskCueCount, 2) * 4 +
    ecommerceConfidenceAdjustment,
  );

  const supportConfidence = toScore(
    (features.contactInfoPresent ? 35 : 0) +
    (features.faqKeywordsPresent ? 25 : 0) +
    (features.formPresent ? 15 : 0) +
    (features.navLinkCount > 0 ? 10 : 0) +
    (features.wordCount >= 120 ? 10 : 0) +
    (features.testimonialKeywordsPresent ? 5 : 0),
  );

  const technicalReadiness = toScore(
    (features.httpsPresent ? 25 : 0) +
    (features.viewportMetaPresent ? 25 : 0) +
    (features.titlePresent ? 10 : 0) +
    (features.metaDescriptionPresent ? 10 : 0) +
    (features.headingCount > 0 ? 10 : 0) +
    (features.wordCount >= 50 ? 10 : 0) +
    (features.formPresent ? 5 : 0) +
    (features.ctaCount > 0 ? 5 : 0),
  );

  const contentDepth = toScore(
    getContentDepthScore(features.wordCount, features.headingCount) +
    (features.h1Count === 1 ? 5 : 0) +
    contentDensityAdjustment,
  );

  return {
    messageClarity,
    valueCommunication,
    actionOrientation,
    formEfficiency,
    navigationOrientation,
    credibilitySignals,
    supportConfidence,
    technicalReadiness,
    contentDepth,
  };
}

function applyGoalMultipliers(baseScores: BehaviouralScores, goalKey: GoalKey): BehaviouralScores {
  const multipliers = GOAL_WEIGHT_MATRICES[goalKey].conceptMultipliers;

  // Reweight the same evidence differently for each evaluation goal.
  return ALL_CONCEPTS.reduce((acc, concept) => {
    acc[concept] = toScore(baseScores[concept] * multipliers[concept]);
    return acc;
  }, {} as BehaviouralScores);
}

function deriveCategoryScores(conceptScores: BehaviouralScores): CategoryScores {
  return TOP_LEVEL_CATEGORIES.reduce((acc, category) => {
    const map = CATEGORY_CONCEPT_MAP[category];
    let total = 0;

    // Category scores are weighted blends of the lower-level behavioural concepts.
    for (const concept of ALL_CONCEPTS) {
      const weight = map[concept] ?? 0;
      if (weight > 0) {
        total += conceptScores[concept] * weight;
      }
    }

    acc[category] = toScore(total);
    return acc;
  }, {} as CategoryScores);
}

function computeTotalScore(categoryScores: CategoryScores, goalKey: GoalKey): number {
  const weights = GOAL_WEIGHT_MATRICES[goalKey].categoryWeights;
  const total = TOP_LEVEL_CATEGORIES.reduce(
    (sum, category) => sum + categoryScores[category] * weights[category],
    0,
  );

  return parseFloat(total.toFixed(2));
}

function deriveRulePenalties(
  features: ExtractedFeatures,
  conceptScores: BehaviouralScores,
  goalKey: GoalKey,
): RulePenalty[] {
  if (features.analysisError) {
    // Failed fetches still return a deterministic result with an explicit technical penalty.
    return [
      {
        rule: `Technical fallback: Page fetch failed (${features.analysisError})`,
        penalty: -35,
      },
    ];
  }

  const penalties: RulePenalty[] = [];
  const cta = features.ctaAnalysis as CtaAnalysis;
  const hasActionIntent = cta.actionCtaCount + cta.mixedCtaCount > 0;
  const hasRiskReduction = cta.riskReductionCues.length > 0 || features.pageRiskReductionCues.length > 0;
  const contentDensity = features.wordCount / Math.max(features.headingCount, 1);

  // Keep the absence of a CTA visible even when later rules also fire.
  if (features.ctaCount === 0) {
    penalties.push({
      rule: 'UX/Friction risk: No clear CTA detected',
      penalty: goalKey === 'contentEngagement' ? -10 : -18,
    });
  }

  if (!features.httpsPresent) penalties.push({ rule: 'Trust/Technical risk: Missing HTTPS', penalty: -10 });
  if (!features.titlePresent) penalties.push({ rule: 'Clarity risk: Missing page title', penalty: -6 });
  if (!features.metaDescriptionPresent) penalties.push({ rule: 'Clarity risk: Missing meta description', penalty: -4 });
  if (!features.viewportMetaPresent) penalties.push({ rule: 'UX/Technical risk: Missing viewport meta', penalty: -5 });
  if (features.ctaCount > 0 && !cta.primaryVerb) {
    penalties.push({ rule: 'Clarity risk: Primary CTA lacks a clear action verb', penalty: -5 });
  }
  if (features.ctaCount > 0 && !hasActionIntent) {
    penalties.push({
      rule: 'UX risk: CTA set is mostly informational, not action-oriented',
      penalty: goalKey === 'contentEngagement' ? -3 : -7,
    });
  }

  // Apply one CTA ambiguity tier to avoid duplicate penalties.
  if (features.ctaCount > 0) {
    const isInformational = cta.primaryCtaType === 'informational';
    const verbMissing = !cta.primaryVerb;
    const hasMixed = cta.mixedCtaCount > 0;

    if (isInformational || verbMissing) {
      penalties.push({
        rule: 'Clarity/UX risk: CTA intent is ambiguous or non-action-oriented',
        penalty: goalKey === 'contentEngagement' ? -7 : -12,
      });
    } else if (hasMixed) {
      penalties.push({
        rule: 'UX risk: Mixed CTA signals may dilute primary conversion intent',
        penalty: goalKey === 'contentEngagement' ? -3 : -6,
      });
    }
  }

  if (features.ctaCount > 4) {
    penalties.push({ rule: 'UX risk: High CTA count may cause choice overload', penalty: -4 });
  }
  if (features.formPresent && features.formPurpose !== 'product') {
    if (features.formFieldCount >= 13) {
      penalties.push({ rule: 'Friction risk: Form is very long (13+ fields)', penalty: -12 });
    } else if (features.formFieldCount >= 10) {
      penalties.push({ rule: 'Friction risk: Form is long (10–12 fields)', penalty: -8 });
    } else if (features.formFieldCount >= 6) {
      penalties.push({ rule: 'Friction risk: Form has moderate friction (6–9 fields)', penalty: -5 });
    }
  }
  if (cta.effortCues.length >= 3) {
    penalties.push({ rule: 'Friction risk: CTA phrasing suggests high user effort', penalty: -6 });
  }
  if (!features.contactInfoPresent) penalties.push({ rule: 'Trust risk: No visible contact info', penalty: -7 });
  if (!features.testimonialKeywordsPresent) penalties.push({ rule: 'Trust risk: No social-proof language', penalty: -5 });
  if (features.wordCount < 80) penalties.push({ rule: 'Clarity risk: Very low page copy', penalty: -7 });
  if (features.wordCount >= 120) {
    if (contentDensity >= 150) {
      penalties.push({ rule: 'Clarity risk: Content is very dense with limited segmentation', penalty: -9 });
    } else if (contentDensity >= 90) {
      penalties.push({ rule: 'Clarity risk: Content density is high and may reduce scannability', penalty: -6 });
    }
  }

  if (
    (goalKey === 'leadGeneration' || goalKey === 'trialSignup' || goalKey === 'bookingConsultation') &&
    cta.primaryCommitmentLevel === 'high'
  ) {
    const weakCta = !cta.primaryVerb || cta.primaryCtaType === 'informational';
    penalties.push({
      rule: 'Goal-fit risk: CTA commitment is too high for early-stage conversion goal',
      penalty: weakCta ? -8 : -6,
    });
  }
  if (
    (goalKey === 'leadGeneration' || goalKey === 'trialSignup' || goalKey === 'bookingConsultation') &&
    !features.formPresent
  ) {
    penalties.push({ rule: 'Goal-fit risk: No form detected for a conversion-dependent goal', penalty: -9 });
  }
  if (goalKey === 'directPurchase' && cta.primaryCommitmentLevel === 'low') {
    penalties.push({ rule: 'Goal-fit risk: CTA commitment is too low for purchase intent', penalty: -6 });
  }
  if (goalKey === 'contentEngagement' && hasActionIntent && cta.primaryCommitmentLevel === 'high') {
    penalties.push({ rule: 'Goal-fit risk: High-commitment CTA may suppress content engagement intent', penalty: -5 });
  }
  if (
    (goalKey === 'leadGeneration' || goalKey === 'trialSignup' || goalKey === 'bookingConsultation') &&
    hasActionIntent &&
    !hasRiskReduction
  ) {
    penalties.push({
      rule: 'Trust/UX risk: Action CTA lacks risk-reduction cue (free, trial, demo, guarantee)',
      penalty: -6,
    });
  }

  const multipliers = GOAL_WEIGHT_MATRICES[goalKey].conceptMultipliers;
  const priorityConcepts = [...ALL_CONCEPTS]
    .sort((a, b) => multipliers[b] - multipliers[a])
    .filter((concept) => multipliers[concept] > 1.1)
    .slice(0, 3);

  // Escalate weak concepts only when that concept is strategically important for the goal.
  for (const concept of priorityConcepts) {
    const score = conceptScores[concept];
    if (score >= 50) continue;
    const penaltyMagnitude = Math.min(10, Math.max(4, Math.round((50 - score) / 5)));
    penalties.push({
      rule: `Goal-fit risk (${GOAL_LABELS[goalKey]}): Weak ${CONCEPT_LABELS[concept]}`,
      penalty: -penaltyMagnitude,
    });
  }

  return penalties.slice(0, 8);
}

function buildConceptDriver(
  concept: BehaviouralConcept,
  score: number,
  features: ExtractedFeatures,
): string {
  const category = DOMINANT_CATEGORY_BY_CONCEPT[concept];
  const cta = features.ctaAnalysis as CtaAnalysis;

  switch (concept) {
    case 'actionOrientation':
      if (features.primaryCtaText) {
        const verb = cta.primaryVerb ? `verb "${cta.primaryVerb}"` : 'no explicit verb';
        return `${category}: CTA "${features.primaryCtaText}" uses ${verb} (${cta.primaryCommitmentLevel} commitment, ${score.toFixed(0)})`;
      }
      return `${category}: Action orientation signal is strong (${score.toFixed(0)})`;
    case 'formEfficiency':
      if (features.formPresent) {
        return `${category}: Form efficiency is healthy (${features.formFieldCount} fields, ${score.toFixed(0)})`;
      }
      return `${category}: Low-friction path detected (no form gate, ${score.toFixed(0)})`;
    case 'contentDepth':
      return `${category}: Content depth is solid (${features.wordCount} words, ${score.toFixed(0)})`;
    default:
      return `${category}: Strong ${CONCEPT_LABELS[concept]} (${score.toFixed(0)})`;
  }
}

function deriveTopDrivers(
  features: ExtractedFeatures,
  conceptScores: BehaviouralScores,
  goalKey: GoalKey,
): string[] {
  if (features.analysisError) {
    return [
      `Fallback analysis used due to fetch failure: ${features.analysisError}`,
      `Goal impact (${GOAL_LABELS[goalKey]}): heavy trust/technical penalty applied`,
    ];
  }

  const multipliers = GOAL_WEIGHT_MATRICES[goalKey].conceptMultipliers;
  const prioritizedConcept = [...ALL_CONCEPTS].sort((a, b) => multipliers[b] - multipliers[a])[0];
  const drivers: string[] = [];
  const cta = features.ctaAnalysis as CtaAnalysis;
  const aiCta = features.aiAssist?.ctaClassification;

  if (conceptScores[prioritizedConcept] >= 60) {
    drivers.push(
      `Goal fit (${GOAL_LABELS[goalKey]}): ${CONCEPT_LABELS[prioritizedConcept]} is strong (${conceptScores[prioritizedConcept].toFixed(0)})`,
    );
  }

  const ecommerce = features.aiAssist?.ecommerceAnalysis;
  if (ecommerce) {
    drivers.push(
      `AI ecommerce: purchase clarity ${ecommerce.scores.purchaseClarity.toFixed(0)}, confidence ${ecommerce.scores.purchaseConfidence.toFixed(0)}, offer strength ${ecommerce.scores.offerStrength.toFixed(0)}`,
    );
  }

  if (cta.primaryVerb && features.primaryCtaText) {
    drivers.push(
      `CTA quality: "${features.primaryCtaText}" uses action verb "${cta.primaryVerb}" with ${cta.primaryCommitmentLevel} commitment`,
    );
  }
  if (cta.riskReductionCues.length > 0) {
    drivers.push(`CTA reassurance: risk-reduction cues detected (${cta.riskReductionCues.join(', ')})`);
  }
  if (features.pageRiskReductionCues.length > 0) {
    drivers.push(`Page reassurance: risk-reduction cues detected (${features.pageRiskReductionCues.join(', ')})`);
  }
  if (features.promotionOfferPresent) {
    drivers.push('Offer visibility: a promotional value cue is present without replacing the primary CTA');
  }
  if (cta.actionCtaCount + cta.mixedCtaCount >= 2) {
    drivers.push(`CTA coverage: ${cta.actionCtaCount + cta.mixedCtaCount} action-oriented CTA options detected`);
  }
  if (aiCta) {
    drivers.push(
      `AI assist: CTA classified as ${aiCta.actionType} / ${aiCta.commitmentLevel} commitment (confidence ${Math.round(aiCta.confidence * 100)}%)`,
    );
  }
  const rankedConcepts = [...ALL_CONCEPTS].sort((a, b) => conceptScores[b] - conceptScores[a]);
  for (const concept of rankedConcepts) {
    if (drivers.length >= 4) break;
    if (conceptScores[concept] < 60) continue;
    const message = buildConceptDriver(concept, conceptScores[concept], features);
    if (!drivers.includes(message)) {
      drivers.push(message);
    }
  }

  if (drivers.length === 0) {
    drivers.push('Baseline behavioural signals detected but no strong conversion drivers.');
  }

  return drivers.slice(0, 4);
}

async function analyzeVariant(
  url: string,
  index: number,
  goalKey: GoalKey,
  goalAssist: GoalMappingAssist,
  activeCriteria: ActiveCriterion[],
  storageState?: RenderedStorageState,
): Promise<VariantComputation> {
  try {
    if (activeCriteria.length > 0) {
      const rendered = await collectRenderedPage(url, storageState);
      const extracted = extractFeaturesFromHtml(rendered.html, rendered.finalUrl);
      const features = {
        ...withAssistMetadata(extracted, goalAssist, null),
      };
      const visualInventory = await analyzeVisualPageWithAi({
        pageType: rendered.pageType,
        visibleText: `${rendered.desktop.visibleText}\nMOBILE:\n${rendered.mobile.visibleText}`,
        controls: [...rendered.desktop.controls, ...rendered.mobile.controls],
        signals: rendered.desktop.signals ?? null,
        desktopScreenshotBase64: rendered.desktop.screenshotBase64,
        mobileScreenshotBase64: rendered.mobile.screenshotBase64,
        visualCaptures: rendered.desktop.visualCaptures,
      });
      if (visualInventory) {
        features.visualInventory = visualInventory;
        const observedCta = visualInventory.primaryCta.text?.trim();
        if (observedCta && visualInventory.confidence >= 0.6) {
          const observedDetail = analyzeCtaText(observedCta);
          const existingCtaAnalysis = features.ctaAnalysis as CtaAnalysis;
          const details = existingCtaAnalysis.details.some((detail) => detail.text.toLowerCase() === observedCta.toLowerCase())
            ? existingCtaAnalysis.details
            : [...existingCtaAnalysis.details, observedDetail];
          features.ctaCount = Math.max(features.ctaCount, details.length, 1);
          features.primaryCtaText = observedCta;
          features.ctaAnalysis = {
            ...existingCtaAnalysis,
            ctaTexts: [...new Set([...existingCtaAnalysis.ctaTexts, observedCta])],
            details,
            primaryCtaText: observedCta,
            primaryVerb: observedDetail.primaryVerb,
            primaryCtaType: observedDetail.ctaType,
            primaryCommitmentLevel: observedDetail.commitmentLevel,
            actionCtaCount: details.filter((detail) => detail.ctaType === 'action').length,
            informationalCtaCount: details.filter((detail) => detail.ctaType === 'informational').length,
            mixedCtaCount: details.filter((detail) => detail.ctaType === 'mixed').length,
          };
        }
      }
      const criterionEvaluation = await evaluateCriteriaForPage(activeCriteria, rendered, visualInventory, goalKey);
      const baselineConceptScores = applyGoalMultipliers(deriveBehaviouralScores(features, goalKey), goalKey);
      const baselineCategories = deriveCategoryScores(baselineConceptScores);
      const categoryLabels: Record<string, string> = {
        SHOPPING_UX: 'Shopping UX',
        TRUST_CONFIDENCE: 'Trust & confidence',
        OFFER_CLARITY: 'Offer clarity',
        PURCHASE_EASE: 'Purchase ease',
        TECHNICAL_ACCESSIBILITY: 'Technical & accessibility',
      };
      const baselineByCriterionCategory: Record<string, number> = {
        SHOPPING_UX: baselineCategories.UX,
        TRUST_CONFIDENCE: baselineCategories.Trust,
        OFFER_CLARITY: baselineCategories.Clarity,
        PURCHASE_EASE: baselineCategories.Friction,
        TECHNICAL_ACCESSIBILITY: baselineCategories.Technical,
      };
      const assessedCriteria = criterionEvaluation.scoreSummary.coverage.assessed;
      const refinementShare = Math.min(0.7, assessedCriteria / (assessedCriteria + 12));
      const categoryScores = Object.fromEntries(Object.entries(categoryLabels).map(([category, label]) => {
        const baseline = baselineByCriterionCategory[category];
        const criterionScore = criterionEvaluation.scoreSummary.categoryScores[category as keyof typeof criterionEvaluation.scoreSummary.categoryScores];
        const score = criterionScore === undefined
          ? baseline
          : baseline * (1 - refinementShare) + criterionScore * refinementShare;
        return [label, toScore(score)];
      }));
      const criterionWeight = new Map(criterionEvaluation.applicable.map((criterion) => [criterion.id, criterion.importanceWeight]));
      const good = criterionEvaluation.results
        .filter((result) => result.status === 'GOOD' && result.confidence >= 0.6)
        .sort((a, b) => (criterionWeight.get(b.criterionId) ?? 0) - (criterionWeight.get(a.criterionId) ?? 0))
        .slice(0, 4);
      const bad = criterionEvaluation.results
        .filter((result) => result.status === 'BAD' && result.confidence >= 0.6 && (result.scoreImpact.penaltyPoints ?? 0) > 0)
        .slice(0, 8);
      const uniquePenalties = [...new Map(bad.map((result) => {
        const rule = readableCardFinding(result.explanation);
        return [rule.toLowerCase(), {
          rule,
          penalty: -(result.scoreImpact.penaltyPoints ?? 0),
        }] as const;
      })).values()];
      const baselinePenalties = deriveRulePenalties(features, baselineConceptScores, goalKey)
        .filter((penalty) => /page fetch|missing https|missing page title|missing meta description|missing viewport|no clear cta|content.*dens|form (?:is very long|is long|has moderate friction)/i.test(penalty.rule))
        .map((penalty) => ({ ...penalty, rule: readableCardFinding(penalty.rule) }));
      const combinedPenalties = [...new Map([...uniquePenalties, ...baselinePenalties]
        .map((penalty) => [penalty.rule.toLowerCase(), penalty] as const)).values()].slice(0, 8);
      const baselineDrivers = deriveTopDrivers(features, baselineConceptScores, goalKey)
        .map(readableCardFinding);
      const combinedDrivers = [...new Set([
        ...good.map((result) => readableCardFinding(result.explanation)),
        ...baselineDrivers,
      ])].slice(0, 4);
      const goalWeights = CRITERION_GOAL_PROFILES[goalKey].categoryWeights;
      const totalWeight = Object.values(goalWeights).reduce((sum, weight) => sum + weight, 0);
      const totalScore = toScore(Object.entries(categoryLabels).reduce((sum, [category, label]) =>
        sum + (categoryScores[label] ?? 0) * goalWeights[category as keyof typeof goalWeights], 0) / totalWeight);
      return {
        index,
        url,
        totalScore,
        categoryScores,
        rulePenalties: combinedPenalties,
        topDrivers: combinedDrivers,
        features,
        criterionResults: criterionEvaluation.results,
        pageType: rendered.pageType,
      };
    }

    const fetchResult = await fetchPageHtml(url);
    const extracted = fetchResult.ok
      ? extractFeaturesFromHtml(fetchResult.html, fetchResult.finalUrl)
      : createFallbackFeatures(fetchResult.finalUrl || url, fetchResult.error);
    const ecommerceContext = fetchResult.ok && goalKey === 'directPurchase'
      ? extractEcommerceAiContext(fetchResult.html, fetchResult.finalUrl)
      : null;
    const ecommerceAssist = ecommerceContext ? await analyzeEcommercePageWithAi(ecommerceContext) : null;
    const ecommerceAdjusted = applyAiPurchaseCta(extracted, ecommerceAssist, ecommerceContext);
    const aiCta = ecommerceAdjusted.primaryCtaText
      ? await classifyPrimaryCtaWithAi(ecommerceAdjusted.primaryCtaText, goalKey)
      : null;
    const features = withAssistMetadata(ecommerceAdjusted, goalAssist, aiCta, ecommerceAssist);

    const baseConceptScores = deriveBehaviouralScores(features, goalKey);
    const goalAdjustedConceptScores = applyGoalMultipliers(baseConceptScores, goalKey);
    const categoryScores = deriveCategoryScores(goalAdjustedConceptScores);

    return {
      index,
      url,
      totalScore: computeTotalScore(categoryScores, goalKey),
      categoryScores,
      rulePenalties: deriveRulePenalties(features, goalAdjustedConceptScores, goalKey),
      topDrivers: deriveTopDrivers(features, goalAdjustedConceptScores, goalKey),
      features,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unexpected analysis error';
    const fallback = createFallbackFeatures(url, message);
    const features = withAssistMetadata(fallback, goalAssist, null);
    const baseConceptScores = deriveBehaviouralScores(features, goalKey);
    const goalAdjustedConceptScores = applyGoalMultipliers(baseConceptScores, goalKey);
    const categoryScores = deriveCategoryScores(goalAdjustedConceptScores);

    return {
      index,
      url,
      totalScore: computeTotalScore(categoryScores, goalKey),
      categoryScores,
      rulePenalties: deriveRulePenalties(features, goalAdjustedConceptScores, goalKey),
      topDrivers: deriveTopDrivers(features, goalAdjustedConceptScores, goalKey),
      features,
    };
  }
}

export interface CreateEvaluationInput {
  urls: string[];
  goal: string;
  goalDescription?: string;
  anonymousSessionId?: string;
  scanMode?: 'SINGLE_PAGE' | 'FULL_SITE';
}

const FULL_SITE_PAGE_WEIGHTS: Record<string, number> = {
  homepage: 0.15,
  collection: 0.15,
  product: 0.30,
  search: 0.10,
  policy: 0.05,
  cart: 0.10,
  checkout: 0.15,
  other: 0.05,
};

function buildStoreSummary(rootUrl: string, variants: VariantComputation[]) {
  const weighted = variants.map((variant) => ({
    variant,
    weight: FULL_SITE_PAGE_WEIGHTS[variant.pageType ?? 'other'] ?? FULL_SITE_PAGE_WEIGHTS.other,
  }));
  const weightTotal = weighted.reduce((sum, item) => sum + item.weight, 0) || 1;
  const categoryNames = [...new Set(variants.flatMap((variant) => Object.keys(variant.categoryScores)))];
  const categoryScores = Object.fromEntries(categoryNames.map((category) => [
    category,
    toScore(weighted.reduce((sum, item) => sum + (item.variant.categoryScores[category] ?? 0) * item.weight, 0) / weightTotal),
  ]));
  return {
    rootUrl,
    overallScore: toScore(weighted.reduce((sum, item) => sum + item.variant.totalScore * item.weight, 0) / weightTotal),
    categoryScores,
    pagesScanned: variants.length,
    pageTypes: variants.reduce<Record<string, number>>((counts, variant) => {
      const pageType = variant.pageType ?? 'other';
      counts[pageType] = (counts[pageType] ?? 0) + 1;
      return counts;
    }, {}),
  };
}

async function mapWithConcurrency<T, R>(items: T[], concurrency: number, mapper: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

async function createEvaluationTracked(input: CreateEvaluationInput, usageTracker: AiUsageTracker) {
  const { urls, goal, goalDescription, anonymousSessionId, scanMode = 'SINGLE_PAGE' } = input;
  const { scoringGoalKey, goalAssist } = await resolveGoalWithAssist(goal, goalDescription);
  const goalKey = scoringGoalKey;
  const start = Date.now();

  const activeVersion = await prisma.libraryVersion.findFirst({
    where: { isActive: true, status: 'PUBLISHED' },
    orderBy: { publishedAt: 'desc' },
    include: { criteria: { include: { categoryMappings: true } } },
  });
  const activeCriteria: ActiveCriterion[] = activeVersion?.criteria.map((criterion) => ({
    id: criterion.id,
    title: criterion.title,
    description: criterion.description,
    rationale: criterion.rationale,
    pageAreas: criterion.pageAreas,
    importanceWeight: criterion.importanceWeight,
    defaultMethod: criterion.defaultMethod,
    evidenceRequirements: criterion.evidenceRequirements && typeof criterion.evidenceRequirements === 'object' && !Array.isArray(criterion.evidenceRequirements)
      ? criterion.evidenceRequirements as Record<string, unknown>
      : null,
    categoryMappings: criterion.categoryMappings,
  })) ?? [];

  const scanPlans = scanMode === 'FULL_SITE'
    ? await Promise.all(urls.slice(0, 2).map((url) => planFullSiteScan(url, goalKey)))
    : [];
  const scanItems: Array<{
    url: string;
    expectedType?: string;
    rootUrl?: string;
    storageState?: RenderedStorageState;
  }> = scanPlans.flatMap((plan) => plan.pages.map((page) => ({
    ...page,
    rootUrl: plan.rootUrl,
    storageState: plan.storageState,
  })));
  const evaluationUrls = scanMode === 'FULL_SITE' ? scanItems.map((item) => item.url) : urls;
  const workItems: Array<{
    url: string;
    expectedType?: string;
    rootUrl?: string;
    storageState?: RenderedStorageState;
  }> = scanMode === 'FULL_SITE'
      ? scanItems
      : urls.map((url) => ({ url }));
  const rawVariantData = await mapWithConcurrency<
    { url: string; expectedType?: string; rootUrl?: string; storageState?: RenderedStorageState },
    VariantComputation
  >(
    workItems,
    scanMode === 'FULL_SITE' ? 5 : Math.min(2, urls.length),
    async (item, index) => {
      const variant = await analyzeVariant(item.url, index, goalKey, goalAssist, activeCriteria, item.storageState);
      return { ...variant, pageType: item.expectedType ?? variant.pageType, siteRootUrl: item.rootUrl };
    },
  );
  const variantData = rawVariantData;
  const storeSummaries = scanMode === 'FULL_SITE'
    ? scanPlans.map((plan) => buildStoreSummary(
      plan.rootUrl,
      variantData.filter((variant) => variant.siteRootUrl === plan.rootUrl),
    )).sort((a, b) => b.overallScore - a.overallScore)
    : [];
  const comparisonSynthesis = storeSummaries.length > 0
    ? await generateComparisonNarrativeWithAi({
      stores: storeSummaries.map((store) => {
        const pages = variantData.filter((variant) => variant.siteRootUrl === store.rootUrl);
        const placementEvidence = pages.flatMap((variant) => {
          const inventory = variant.features.visualInventory;
          if (!inventory || typeof inventory !== 'object' || Array.isArray(inventory)) return [];
          const record = inventory as { primaryCta?: { text?: string | null; location?: string | null }; evidence?: Record<string, string[]> };
          const cta = record.primaryCta?.text && record.primaryCta.location
            ? [`${record.primaryCta.text} — ${record.primaryCta.location}`]
            : [];
          const located = Object.entries(record.evidence ?? {}).flatMap(([kind, values]) =>
            values.filter((value) => /above|below|beneath|near|next to|footer|header|top|bottom|beside|under/i.test(value))
              .map((value) => `${kind}: ${value}`),
          );
          const locatedFindings = [...variant.topDrivers, ...variant.rulePenalties.map((penalty) => penalty.rule)]
            .filter((value) => /above|below|beneath|near|next to|footer|header|top|bottom|beside|under/i.test(value));
          return [...cta, ...located, ...locatedFindings];
        });
        const observedOffers = pages.flatMap((variant) => {
          const extractedOffers = Array.isArray(variant.features.promotionalCtaTexts)
            ? variant.features.promotionalCtaTexts.filter((value): value is string => typeof value === 'string')
            : [];
          const inventory = variant.features.visualInventory;
          const visualOffers = inventory && typeof inventory === 'object' && !Array.isArray(inventory)
            ? (inventory as VisualPageInventory).evidence.offers
            : [];
          return [...extractedOffers, ...visualOffers];
        });
        const visualIssues = pages.flatMap((variant) => {
          const inventory = variant.features.visualInventory;
          return inventory && typeof inventory === 'object' && !Array.isArray(inventory)
            ? (inventory as VisualPageInventory).visualIssues
            : [];
        });
        const observedEvidence = pages.flatMap((variant) => {
          const inventory = variant.features.visualInventory;
          if (!inventory || typeof inventory !== 'object' || Array.isArray(inventory)) return [];
          const visual = inventory as VisualPageInventory;
          const cta = [visual.primaryCta.text, visual.primaryCta.location, visual.primaryCta.prominence]
            .filter((value): value is string => Boolean(value?.trim()));
          const categoryEvidence = Object.entries(visual.evidence).flatMap(([category, values]) =>
            values.map((value) => `${category}: ${value}`),
          );
          return [
            ...(visual.pageSummary ? [`${visual.pageType}: ${visual.pageSummary}`] : []),
            ...(cta.length > 0 ? [`Primary CTA: ${cta.join(' — ')}`] : []),
            ...visual.sections.map((section) => `Page section: ${section}`),
            ...categoryEvidence,
          ];
        });
        return {
          url: store.rootUrl,
          score: store.overallScore,
          categoryScores: store.categoryScores,
          strengths: [...new Set(pages.flatMap((variant) => variant.topDrivers))].slice(0, 6),
          weaknesses: pages.flatMap((variant) => variant.rulePenalties)
            .sort((a, b) => a.penalty - b.penalty)
            .slice(0, 4)
            .map((penalty) => penalty.rule),
          placementEvidence: [...new Set(placementEvidence)].slice(0, 8),
          observedOffers: [...new Set(observedOffers)].slice(0, 8),
          observedEvidence: [...new Set(observedEvidence)].slice(0, 24),
          visualIssues: [...new Set(visualIssues)].slice(0, 6),
        };
      }),
    })
    : null;
  const siteSummary = scanMode === 'FULL_SITE' ? {
    stores: storeSummaries,
    comparisonNarrative: comparisonSynthesis?.narrative ?? null,
    storeInsights: comparisonSynthesis?.storeInsights ?? [],
  } : null;

  const ranked = [...variantData].sort((a, b) => b.totalScore - a.totalScore);
  const rankMap = new Map<number, number>(ranked.map((variant, rankIndex) => [variant.index, rankIndex + 1]));

  const processingTime = Date.now() - start;

  const evaluation = await prisma.evaluation.create({
    data: {
      goal,
      urls: evaluationUrls,
      anonymousSessionId: anonymousSessionId ?? null,
      processingTime,
      scanMode,
      siteSummary: siteSummary
        ? siteSummary as unknown as Prisma.InputJsonValue
        : Prisma.JsonNull,
      crawlReport: scanPlans.length > 0 ? {
        stores: scanPlans.map((plan) => ({
          rootUrl: plan.rootUrl,
          pages: plan.pages,
          shopperFlow: plan.shopperFlow,
        })),
      } as unknown as Prisma.InputJsonValue : Prisma.JsonNull,
      aiUsage: summarizeAiUsage(usageTracker) as unknown as Prisma.InputJsonValue,
      variants: {
        create: variantData.map((variant) => ({
          url: variant.url,
          rank: rankMap.get(variant.index) ?? 1,
          totalScore: variant.totalScore,
          categoryScores: variant.categoryScores as unknown as Prisma.InputJsonValue,
          rulePenalties: variant.rulePenalties as unknown as Prisma.InputJsonValue,
          topDrivers: variant.topDrivers as unknown as Prisma.InputJsonValue,
          features: variant.features as Prisma.InputJsonValue,
          siteRootUrl: variant.siteRootUrl ?? null,
          pageType: variant.pageType ?? null,
          ...(variant.criterionResults ? {
            criterionResults: {
              create: variant.criterionResults
                .map((result) => ({
                criterionId: result.criterionId,
                status: result.status,
                method: result.method,
                evidence: result.evidence,
                explanation: result.explanation,
                confidence: result.confidence,
                scoreImpact: result.scoreImpact,
                evaluatorVersion: 'cake-playwright-v1',
                })),
            },
          } : {}),
        })),
      },
    },
    include: { variants: { include: { criterionResults: { include: { criterion: true } } } } },
  });

  return evaluation;
}

export async function createEvaluation(input: CreateEvaluationInput) {
  const tracker = createAiUsageTracker();
  return withAiUsageTracking(tracker, () => createEvaluationTracked(input, tracker));
}

export async function listEvaluations() {
  const evaluations = await prisma.evaluation.findMany({
    include: { variants: true },
    orderBy: { createdAt: 'desc' },
  });

  return evaluations.map((ev) => {
    const top = ev.variants.reduce(
      (best, variant) => (variant.totalScore > best.totalScore ? variant : best),
      ev.variants[0],
    );

    return {
      id: ev.id,
      createdAt: ev.createdAt,
      goal: ev.goal,
      topScore: top?.totalScore ?? null,
      topUrl: top?.url ?? null,
    };
  });
}

export async function getEvaluation(id: string) {
  const evaluation = await prisma.evaluation.findUnique({
    where: { id },
    include: {
      variants: {
        orderBy: { rank: 'asc' },
        include: { criterionResults: { include: { criterion: true }, orderBy: { createdAt: 'asc' } } },
      },
    },
  });

  return evaluation ?? null;
}

export async function deleteEvaluation(id: string): Promise<boolean> {
  const existing = await prisma.evaluation.findUnique({
    where: { id },
    select: { id: true },
  });

  if (!existing) {
    return false;
  }

  await prisma.$transaction([
    prisma.variant.deleteMany({ where: { evaluationId: id } }),
    prisma.evaluation.delete({ where: { id } }),
  ]);

  return true;
}

export async function deleteAllEvaluations() {
  const deletedVariants = await prisma.variant.deleteMany();
  const deletedEvaluations = await prisma.evaluation.deleteMany();

  return {
    deletedEvaluations: deletedEvaluations.count,
    deletedVariants: deletedVariants.count,
  };
}
