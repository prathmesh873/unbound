import { handleAdminLog } from '../../_lib/events/admin_tools.js';

export const onRequestGet = (ctx) => handleAdminLog(ctx);
