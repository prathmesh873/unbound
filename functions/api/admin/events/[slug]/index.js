import { handleAdminEventSave } from '../../../../_lib/events/admin.js';

export const onRequestPut = (ctx) => handleAdminEventSave(ctx);
