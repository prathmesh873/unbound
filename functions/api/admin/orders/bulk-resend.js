import { handleAdminBulkResend } from '../../../_lib/handlers_admin.js';

export const onRequestPost = (ctx) => handleAdminBulkResend(ctx);
