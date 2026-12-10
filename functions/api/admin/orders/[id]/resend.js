import { handleAdminResend } from '../../../../_lib/events/admin.js';

export const onRequestPost = (ctx) => handleAdminResend(ctx);
