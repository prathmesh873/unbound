import { handleStatus } from '../_lib/membership/handlers.js';

export const onRequestGet = (ctx) => handleStatus(ctx);
