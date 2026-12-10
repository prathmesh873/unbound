import { handleAdminStuckOrders } from '../../../_lib/events/admin_tools.js';

export const onRequestGet = (ctx) => handleAdminStuckOrders(ctx);
