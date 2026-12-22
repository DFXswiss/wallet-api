import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { configureWalletApp } from './app-setup';
import { readWalletRuntimeConfig } from './config/environment';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { bodyParser: false });
  const runtime = readWalletRuntimeConfig();
  // CORS follows the relying parties: those of the test profile of a local run (`WALLET_LOC_PROFILE`), else the
  // environment's.
  configureWalletApp(app, runtime.profile, process.env.PASSKEY_ORIGIN, process.env.PASSKEY_LOCAL_ORIGIN);
  await app.listen(runtime.port);
}

void bootstrap();
