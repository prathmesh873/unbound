import { handleOrderVerify } from '../../_lib/events/public.js';

export const onRequestPost = (ctx) => handleOrderVerify(ctx);
