import { handleAdminOrderUpdate } from '../../../../_lib/events/admin_tools.js';

export const onRequestPost = (ctx) => handleAdminOrderUpdate(ctx);
