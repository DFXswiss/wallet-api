import { INestApplication, ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { json } from 'express';
import { recordRequestTime } from './common/request-time';
import { WalletExceptionFilter, walletParserErrorMiddleware } from './common/wallet-exception.filter';
import { configureCors } from './config/cors';
import { WalletEnvironment } from './config/environment';

/**
 * The request pipeline of the service: the record of the request time, CORS, body parsers, prefix, validation, error
 * filter, and the API docs. Used by `main.ts` and by the architecture test, so the test runs every endpoint through the
 * same pipeline as production.
 */
export function configureWalletApp(
  app: INestApplication,
  environment: WalletEnvironment,
  passkeyOrigin: string | undefined,
  localOrigin?: string,
): void {
  // First, so the time of a request holds everything the pipeline does.
  app.use(recordRequestTime);
  configureCors(app, environment, passkeyOrigin, localOrigin);
  // JSON is the only body format of the API. There is deliberately no form (urlencoded) parser: no route takes form
  // bodies, and parsing deeply nested form keys before routing blocked the event loop for seconds.
  app.use(json({ limit: '1mb' }));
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
