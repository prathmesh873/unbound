import { handleOrderStatus } from '../../_lib/events/public.js';

export const onRequestGet = (ctx) => handleOrderStatus(ctx);
