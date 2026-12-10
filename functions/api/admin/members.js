import { handleAdminMembers } from '../../_lib/membership/handlers.js';

export const onRequestGet = (ctx) => handleAdminMembers(ctx);
