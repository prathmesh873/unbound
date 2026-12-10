import { handleDailySummary } from '../../_lib/reports/handlers.js';

export const onRequestPost = (ctx) => handleDailySummary(ctx);
