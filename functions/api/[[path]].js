import { json } from '../_lib/shared/http.js';

// Any /api address that does not exist answers with a clear JSON "not found" (never a web page).
export const onRequest = () => json({ error: 'Not found' }, 404);
