import { handleAdminScan } from '../../_lib/events/admin.js';

export const onRequestPost = (ctx) => handleAdminScan(ctx);
