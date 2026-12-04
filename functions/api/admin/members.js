import { handleAdminMembers } from '../../_lib/handlers.js';

export const onRequestGet = (ctx) => handleAdminMembers(ctx);
