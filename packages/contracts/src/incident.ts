/**
 * Incident ingestion contract (monitored app → NEXUS).
 * POST /api/incidents  with header `x-nexus-ingest-token: <NEXUS_INGEST_TOKEN>`.
 */
import { z } from 'zod';

export const IncidentReportSchema = z.object({
  /** Client-generated id (idempotency). */
  id: z.string().min(4).max(80).optional(),
  source: z.object({
    app: z.string(), // "nexus-demo-shop"
    service: z.string().default('web'),
    environment: z.enum(['production', 'preview', 'development']).default('production'),
    /** Public origin of the app, used by NEXUS connectors to replay requests (e.g. https://nexus-demo-shop.vercel.app). */
    baseUrl: z.string().url(),
    commitSha: z.string().optional(),
    repo: z.string().optional(), // "owner/name"
  }),
  occurredAt: z.string(),
  error: z.object({
    name: z.string(),
    message: z.string(),
    stack: z.string().optional(),
  }),
  /** The request that failed — replayable. */
  request: z
    .object({
      method: z.string(),
      path: z.string(),
      query: z.record(z.string(), z.string()).optional(),
      body: z.unknown().optional(),
    })
    .optional(),
  route: z.string().optional(),
  severity: z.enum(['low', 'medium', 'high', 'critical']).default('high'),
  tags: z.record(z.string(), z.string()).default({}),
});
export type IncidentReport = z.infer<typeof IncidentReportSchema>;

export interface IncidentView {
  id: string; // inc_<…>
  title: string;
  signature: string;
  component: string | null;
  status: 'open' | 'processing' | 'resolved' | 'unresolved';
  occurrences: number;
  runId: string | null;
  report: IncidentReport;
  createdAt: string;
  updatedAt: string;
}

export interface IngestResponse {
  incidentId: string;
  runId: string | null;
  deduplicated: boolean;
}
