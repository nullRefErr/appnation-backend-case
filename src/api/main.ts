import { config } from '../config';
import { logger } from '../shared/logger';
import { createApp } from './app';

createApp()
  .then((app) => app.listen(config.port, '0.0.0.0'))
  .then(() => logger.info({ requestId: null, port: config.port }, 'api listening'))
  .catch((err) => {
    logger.fatal({ requestId: null, err }, 'api failed to start');
    process.exit(1);
  });
