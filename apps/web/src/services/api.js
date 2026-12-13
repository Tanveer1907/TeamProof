import axios from 'axios';

export const api = axios.create({
  baseURL: '/api/v1',
  withCredentials: true,
  headers: { 'Content-Type': 'application/json' },
});

// Bind each request to the session that issued it, including non-Query page reads.
let session = new AbortController();
export function cancelSessionRequests() {
  const previous = session;
  session = new AbortController();
  previous.abort();
}

api.interceptors.request.use(config => {
  config.sessionSignal = session.signal;
  config.signal = config.signal && AbortSignal.any
    ? AbortSignal.any([config.signal, session.signal])
    : config.signal || session.signal;
  return config;
}, undefined, { synchronous: true });

api.interceptors.response.use(
  response => {
    if (response.config.sessionSignal.aborted) throw new axios.CanceledError();
    return response;
  },
  error => {
    if (axios.isCancel(error) || error.config?.sessionSignal?.aborted) {
      return Promise.reject(new axios.CanceledError());
    }
    const status = error.response?.status;
    const detail = error.response?.data?.error;
    const message = status >= 500 ? 'The service is unavailable. Please try again.'
      : typeof detail === 'string' ? detail : 'Request failed. Please try again.';
    // Never pass through the raw Axios error, which can hold credentials or uploads.
    const safe = new Error(message);
    safe.status = status;
    if (status === 401 && !['/auth/login', '/auth/register', '/auth/logout', '/auth/me'].includes(error.config?.url)) {
      window.dispatchEvent(new Event('teamproof:expired'));
    }
    return Promise.reject(safe);
  }
);
