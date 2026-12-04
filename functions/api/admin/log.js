import { handleAdminLog } from '../../_lib/handlers_admin.js';

export const onRequestGet = (ctx) => handleAdminLog(ctx);
