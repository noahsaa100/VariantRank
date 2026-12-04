import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { DashboardLayout } from './components/DashboardLayout';
import { NewEvaluation } from './pages/NewEvaluation';
import { Results } from './pages/Results';
import { VariantDetail } from './pages/VariantDetail';
import { History } from './pages/History';
import { Compare } from './pages/Compare';
import { Data } from './pages/Data';
import { ImportReview } from './pages/ImportReview';
import { EvaluationRunProvider } from './context/EvaluationRunContext';

function App() {
  return (
    <BrowserRouter>
      <EvaluationRunProvider>
        <Routes>
          <Route element={<DashboardLayout />}>
            <Route path="/" element={<NewEvaluation />} />
            <Route path="/results/:id" element={<Results />} />
            <Route path="/results/:id/variant/:variantId" element={<VariantDetail />} />
            <Route path="/history" element={<History />} />
            <Route path="/compare" element={<Compare />} />
            <Route path="/data" element={<Data />} />
            <Route path="/data/imports/:importId" element={<ImportReview />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Routes>
      </EvaluationRunProvider>
    </BrowserRouter>
  );
}

export default App;
