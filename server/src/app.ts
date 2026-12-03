import express from 'express';
import cors from 'cors';
import evaluationRoutes from './routes/evaluationRoutes';
import dataRoutes from './routes/dataRoutes';

const app = express();

const allowedOrigins = process.env.CORS_ORIGIN
  ?.split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

app.use(cors({
  origin: allowedOrigins?.length ? allowedOrigins : true,
}));
app.use(express.json());

app.get('/api/health', (_request, response) => {
  response.json({ status: 'ok' });
});

app.use('/api', evaluationRoutes);
app.use('/api/data', dataRoutes);

export default app;
