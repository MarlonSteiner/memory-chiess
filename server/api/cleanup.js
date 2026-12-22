import { del, list } from '@vercel/blob';
import { sweep } from '../lib/cleanup.js';

// Vercel runs this once a day (vercel.json) and signs the call with CRON_SECRET. Nobody else can start it.
export default async function cleanup(req, res) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: 'Not allowed.' });
  return res.status(200).json({ removed: await sweep({ list, del }) });
}
