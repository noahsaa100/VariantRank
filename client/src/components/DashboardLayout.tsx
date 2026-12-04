import { Link, NavLink, Outlet, useLocation } from 'react-router-dom';
import { ButtonLink } from './Button';
import styles from './DashboardLayout.module.css';
import { useEvaluationRun } from '../context/EvaluationRunContext';

const NAV_ITEMS = [
  { to: '/', label: 'New Evaluation' },
  { to: '/history', label: 'History' },
  { to: '/compare', label: 'Compare' },
  { to: '/data', label: 'Data' },
];

function getPageTitle(pathname: string): string {
  if (pathname === '/') return 'New Evaluation';
  if (pathname.startsWith('/results/')) return 'Results';
  if (pathname === '/history') return 'Evaluation History';
  if (pathname === '/compare') return 'Compare Evaluations';
  if (pathname.startsWith('/data')) return 'Data';
  return 'VariantRank';
}

export function DashboardLayout() {
  const location = useLocation();
  const { status, elapsedSeconds, resultId } = useEvaluationRun();
  const runProgress = elapsedSeconds < 10
    ? 8 + elapsedSeconds * 1.4
    : elapsedSeconds < 35
      ? 22 + (elapsedSeconds - 10) * 1.2
      : elapsedSeconds < 75
        ? 52 + (elapsedSeconds - 35) * 0.7
        : Math.min(95, 80 + (elapsedSeconds - 75) * 0.2);

  return (
    <div className={styles.shell}>
      <aside className={styles.sidebar}>
        <Link to="/" className={styles.brand}>VariantRank</Link>
        <p className={styles.subtitle}>Decision Support</p>
        <nav className={styles.nav} aria-label="Primary">
          {NAV_ITEMS.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.to === '/'}
              className={({ isActive }) =>
                `${styles.navLink} ${isActive ? styles.navLinkActive : ''}`
              }
            >
              {item.label}
            </NavLink>
          ))}
        </nav>
        <p className={styles.sidebarNote}>Evidence-led ecommerce evaluation.</p>
      </aside>

      <div className={styles.main}>
        <header className={styles.topbar}>
          <div>
            <p className={styles.topbarEyebrow}>Workspace</p>
            <h1 className={styles.topbarTitle}>{getPageTitle(location.pathname)}</h1>
          </div>
          <div className={styles.topbarActions}>
            {status === 'running' && (
              <Link className={styles.runProgress} to="/" aria-label={`Evaluation running for ${elapsedSeconds} seconds. View progress.`}>
                <span className={styles.runProgressLabel}>Evaluation running · {elapsedSeconds}s</span>
                <span className={styles.runProgressTrack}>
                  <span className={styles.runProgressBar} style={{ width: `${runProgress}%` }} />
                </span>
              </Link>
            )}
            {status === 'succeeded' && resultId && (
              <Link className={`${styles.runStatus} ${styles.runStatusReady}`} to={`/results/${resultId}`}>
                Your evaluation is ready · View result
              </Link>
            )}
            {status === 'failed' && (
              <Link className={`${styles.runStatus} ${styles.runStatusError}`} to="/">Evaluation failed · View details</Link>
            )}
            <ButtonLink to="/">{status === 'running' ? 'View Progress' : 'Run Evaluation'}</ButtonLink>
          </div>
        </header>

        <main className={styles.content}>
          <Outlet />
        </main>
      </div>
    </div>
  );
}
