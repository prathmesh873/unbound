import { handleAdminBulkResend } from '../../../_lib/events/admin_tools.js';

export const onRequestPost = (ctx) => handleAdminBulkResend(ctx);
