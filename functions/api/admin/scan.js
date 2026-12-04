import { handleAdminScan } from '../../_lib/handlers_events.js';

export const onRequestPost = (ctx) => handleAdminScan(ctx);
