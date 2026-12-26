import { handleAdminCoffee, handleAdminCoffeeStats } from '../../_lib/events/admin.js';

export const onRequestGet = (ctx) => handleAdminCoffeeStats(ctx);
export const onRequestPost = (ctx) => handleAdminCoffee(ctx);
