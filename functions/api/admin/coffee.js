import { handleAdminCoffee } from '../../_lib/events/admin.js';

export const onRequestPost = (ctx) => handleAdminCoffee(ctx);
