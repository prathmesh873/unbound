import { handleAdminReconcile } from '../../../../_lib/handlers_admin.js';

export const onRequestPost = (ctx) => handleAdminReconcile(ctx);
