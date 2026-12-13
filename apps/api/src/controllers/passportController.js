import { readMyPassport, readProjects, readEvidence } from '../services/passportService.js';
import { readContributions, readRequests, readRetained } from '../services/recognitionService.js';

function hasBody(req) {
  return req.headers['transfer-encoding'] !== undefined
    || Number(req.headers['content-length']) > 0
    || req.rawBody?.length > 0
    || Object.keys(req.body ?? {}).length > 0;
}

function handleRead(reader, acceptsCursor = false) {
  return async (req, res) => {
    try {
      // Inspect the original entries so a nested or repeated key cannot be
      // silently dropped or combined by the application's query parser.
      const start = req.originalUrl.indexOf('?');
      const query = new URLSearchParams(start < 0 ? '' : req.originalUrl.slice(start));
      const after = query.get('after');
      const validQuery = query.size === 0 || (
        acceptsCursor && query.size === 1 && after !== null && /^[0-9a-f]{24}$/.test(after)
      );
      if (hasBody(req) || !validQuery) {
        return res.status(400).json({ error: 'Invalid passport request' });
      }
      res.json(await reader(req.user, after));
    } catch {
      console.error('Passport read failed');
      res.status(500).json({ error: 'Unable to load passport' });
    }
  };
}

export const getMyPassport = handleRead(readMyPassport);
export const getMyProjects = handleRead(readProjects, true);
export const getMyEvidence = handleRead(readEvidence, true);

export const getMyContributions = handleRead(readContributions, true);
export const getMyRequests = handleRead(readRequests, true);

export const getMyRetained = handleRead(readRetained);
