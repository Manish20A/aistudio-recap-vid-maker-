import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { createServer as createViteServer } from 'vite';

// Load the environment BEFORE the server modules are evaluated. With a static
// import, ESM hoisting evaluates apiRouter (and every provider module) first,
// so any module-level `process.env.X` read sees an empty string and the whole
// key ring looks unconfigured.
dotenv.config();

const currentDirname = typeof __dirname !== 'undefined' ? __dirname : process.cwd();

async function startServer() {
  const { apiRouter } = await import('./src/server/apiRouter.js');
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  app.use(express.json({ limit: '150mb' }));
  app.use(express.urlencoded({ extended: true, limit: '150mb' }));

  // API routes FIRST
  app.use('/api', apiRouter);

  // Google OAuth redirect target (default http://localhost:3000/oauth2callback).
  // Mounted at the pathname of YOUTUBE_REDIRECT_URI so the registered redirect
  // URI in Google Cloud Console is all that needs to match.
  const { youtubeOAuthCallbackHandler, getYouTubeConfig } = await import('./src/server/youtubeUpload.js');
  let oauthCallbackPath = '/oauth2callback';
  try {
    oauthCallbackPath = new URL(getYouTubeConfig().redirectUri).pathname || '/oauth2callback';
  } catch {
    // Malformed override: fall back to the documented default path.
  }
  app.get(oauthCallbackPath, youtubeOAuthCallbackHandler);

  // Vite middleware in dev, static dist in production
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true, host: '0.0.0.0', port: PORT },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.basename(currentDirname) === 'dist' ? currentDirname : path.join(currentDirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Manga Video Recap Studio server running on http://localhost:${PORT}`);
  });
}

startServer();
