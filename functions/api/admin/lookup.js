import { handleAdminLookup } from '../../_lib/membership/handlers.js';

export const onRequestGet = (ctx) => handleAdminLookup(ctx);
