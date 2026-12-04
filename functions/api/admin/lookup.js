import { handleAdminLookup } from '../../_lib/handlers.js';

export const onRequestGet = (ctx) => handleAdminLookup(ctx);
