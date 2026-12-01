import { INestApplication, ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { json, raw, urlencoded } from 'express';
import type { IncomingMessage } from 'node:http';
import { WalletExceptionFilter, walletParserErrorMiddleware } from './common/wallet-exception.filter';
import { configureCors } from './config/cors';
import { WalletEnvironment } from './config/environment';

/**
 * The request pipeline of the service: CORS, body parsers, prefix, validation, error filter, and the API docs. Used by
 * `main.ts` and by the architecture test, so the test runs every endpoint through the same pipeline as production.
 */
export function configureWalletApp(
  app: INestApplication,
  environment: WalletEnvironment,
  passkeyOrigin: string | undefined,
): void {
  configureCors(app, environment, passkeyOrigin);
  app.use(
    raw({
      type: (request: IncomingMessage) => /\/wallet\/esplora\/[^/?]+\/tx$/.test((request.url ?? '').split('?')[0]),
      limit: '10mb',
    }),
  );
  app.use(json({ limit: '1mb' }));
  app.use(urlencoded({ extended: true, limit: '1mb' }));
  const filter = new WalletExceptionFilter();
  app.use(walletParserErrorMiddleware(filter));
  app.setGlobalPrefix('v1');
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: false,
    }),
  );
  app.useGlobalFilters(filter);

  const swaggerConfig = new DocumentBuilder()
    .setTitle('Wallet API')
    .setDescription('Public non-custodial wallet API')
    .setVersion('1.0')
    .addBearerAuth()
    .build();
  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('v1/wallet/docs', app, document);
}
