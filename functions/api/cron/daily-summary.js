import { handleDailySummary } from '../../_lib/handlers_summary.js';

export const onRequestPost = (ctx) => handleDailySummary(ctx);
