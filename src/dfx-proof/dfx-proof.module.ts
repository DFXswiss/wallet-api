import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { DfxProofController } from './dfx-proof.controller';
import { DfxProofLimiter } from './dfx-proof.limiter';
import { DfxProofService } from './dfx-proof.service';
import { DfxProofStore } from './dfx-proof.store';

/** The statement for the DFX login that an address belongs to the wallet account (README.md, "DFX sign-in statement"). */
@Module({
  imports: [AuthModule],
  controllers: [DfxProofController],
  providers: [DfxProofService, DfxProofStore, DfxProofLimiter],
})
export class DfxProofModule {}
