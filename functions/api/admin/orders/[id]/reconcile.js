import { handleAdminReconcile } from '../../../../_lib/events/admin_tools.js';

export const onRequestPost = (ctx) => handleAdminReconcile(ctx);
