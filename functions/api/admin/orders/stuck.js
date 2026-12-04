import { handleAdminStuckOrders } from '../../../_lib/handlers_admin.js';

export const onRequestGet = (ctx) => handleAdminStuckOrders(ctx);
