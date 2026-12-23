import { handleAdminDeleteOrder } from '../../../../_lib/events/admin_tools.js';

export const onRequestPost = (ctx) => handleAdminDeleteOrder(ctx);
