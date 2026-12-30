import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds the assets of the EVM networks to the central registry (README.md "Assets", docs/evm-foundation.md section 3):
 * the networks BinanceSmartChain, Polygon, Arbitrum, Optimism and Base beside Ethereum, and on the six networks every
 * asset DFX buys or sells there, with FPS, WFPS and ZCHF. Ids, symbols, names and contracts are those of
 * `GET https://api.dfx.swiss/v1/asset`, the contracts in the checksummed form of EIP-55; the decimals of a token are
 * those its contract answers. `Ethereum:ETH` is in the registry already and stays as it is.
 *
 * Which entries are the same asset is stated by the last column of each row (`wallet_asset.asset`): USDC is one asset on
 * every network, bridged USDC (USDC.e, USDbC) is not USDC. The decimals belong to the entry: USDC and USDT have 18 on
 * BinanceSmartChain and 6 elsewhere.
 *
 * No entry can be sent or received. The grants of the registry stay as they are: the role `wallet_api` only reads it.
 */
export class EvmAssets1799520000000 implements MigrationInterface {
  name = 'EvmAssets1799520000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`INSERT INTO "wallet_network" ("id", "name", "family", "testnet", "sort_order") VALUES
      ('BinanceSmartChain', 'BNB Smart Chain', 'evm', false, 60),
      ('Polygon', 'Polygon', 'evm', false, 70),
      ('Arbitrum', 'Arbitrum', 'evm', false, 80),
      ('Optimism', 'Optimism', 'evm', false, 90),
      ('Base', 'Base', 'evm', false, 100)`);

    await queryRunner.query(`INSERT INTO "wallet_asset_identity" ("id", "symbol", "name", "testnet", "sort_order") VALUES
      ('BNB', 'BNB', 'Binance Coin', false, 60),
      ('POL', 'POL', 'Polygon', false, 70),
      ('1INCH', '1INCH', '1Inch', false, 1010),
      ('AAVE', 'AAVE', 'Aave', false, 1020),
      ('APE', 'APE', 'ApeCoin', false, 1030),
      ('ARB', 'ARB', 'Arbitrum', false, 1040),
      ('AXS', 'AXS', 'Axie Infinity', false, 1050),
      ('BAT', 'BAT', 'Basic Attention', false, 1060),
      ('BBTC', 'BBTC', 'Binance Wrapped BTC', false, 1070),
      ('BTCB', 'BTCB', 'Binance-Peg BTC', false, 1080),
      ('CHZ', 'CHZ', 'Chiliz', false, 1090),
      ('COMP', 'COMP', 'Compound', false, 1100),
      ('CRV', 'CRV', 'Curve DAO', false, 1110),
      ('DEPS', 'DEPS', 'dEURO Protocol Share', false, 1120),
      ('dEURO', 'dEURO', 'Decentralized EURO', false, 1130),
      ('DGC', 'DGC', 'Denario Gold Coin', false, 1140),
      ('DSC', 'DSC', 'Denario Silver Coin', false, 1150),
      ('EURC', 'EURC', 'EURO Coin', false, 1160),
      ('EURS', 'EURS', 'STASIS EURS', false, 1170),
      ('FPS', 'FPS', 'Frankencoin Pool Share', false, 1180),
      ('GMX', 'GMX', 'GMX', false, 1190),
      ('GRT', 'GRT', 'The Graph', false, 1200),
      ('kBTC', 'kBTC', 'Kraken Wrapped Bitcoin', false, 1210),
      ('LINK', 'LINK', 'Chainlink', false, 1220),
      ('MANA', 'MANA', 'Decentraland', false, 1230),
      ('MKR', 'MKR', 'Maker', false, 1240),
      ('nDEPS', 'nDEPS', 'dEURO Protocol Share', false, 1250),
      ('ONDO', 'ONDO', 'Ondo Finance', false, 1260),
      ('QNT', 'QNT', 'Quant', false, 1270),
      ('RPL', 'RPL', 'Rocket Pool', false, 1280),
      ('SAND', 'SAND', 'The Sandbox', false, 1290),
      ('SNX', 'SNX', 'Synthetix Network', false, 1300),
      ('SUSHI', 'SUSHI', 'Sushi', false, 1310),
      ('UNI', 'UNI', 'Uniswap', false, 1320),
      ('USDbC', 'USDbC', 'Bridged USDC', false, 1330),
      ('USDC', 'USDC', 'USD Coin', false, 1340),
      ('USDC.e', 'USDC.e', 'Bridged USDC', false, 1350),
      ('USDT', 'USDT', 'Tether', false, 1360),
      ('WBTC', 'WBTC', 'Wrapped BTC', false, 1370),
      ('WFPS', 'WFPS', 'Wrapped Frankencoin Pool Share', false, 1380),
      ('XAUt', 'XAUt', 'Tether Gold', false, 1390),
      ('ZCHF', 'ZCHF', 'Frankencoin', false, 1400)`);

    await queryRunner.query(`INSERT INTO "wallet_asset"
      ("id", "network_id", "symbol", "name", "decimals", "type", "contract_address", "send", "receive", "sort_order",
       "asset")
      VALUES
      ('BinanceSmartChain:BNB', 'BinanceSmartChain', 'BNB', 'Binance Coin', 18, 'native', NULL, false, false, 2000, 'BNB'),
      ('Polygon:POL', 'Polygon', 'POL', 'Polygon', 18, 'native', NULL, false, false, 3000, 'POL'),
      ('Arbitrum:ETH', 'Arbitrum', 'ETH', 'Ether', 18, 'native', NULL, false, false, 4000, 'ETH'),
      ('Optimism:ETH', 'Optimism', 'ETH', 'Ether', 18, 'native', NULL, false, false, 5000, 'ETH'),
      ('Base:ETH', 'Base', 'ETH', 'Ether', 18, 'native', NULL, false, false, 6000, 'ETH')`);

    await queryRunner.query(`INSERT INTO "wallet_asset"
      ("id", "network_id", "symbol", "name", "decimals", "type", "contract_address", "send", "receive", "sort_order",
       "asset")
      SELECT t."network" || ':' || t."symbol", t."network", t."symbol", t."name", t."decimals", 'token', t."contract",
        false, false, t."sort_order", t."asset"
      FROM (VALUES
      ('Ethereum', '1INCH', '1Inch', 18, '0x111111111117dC0aa78b770fA6A738034120C302', 1010, '1INCH'),
      ('Ethereum', 'AAVE', 'Aave', 18, '0x7Fc66500c84A76Ad7e9c93437bFc5Ac33E2DDaE9', 1020, 'AAVE'),
      ('Ethereum', 'APE', 'ApeCoin', 18, '0x4d224452801ACEd8B2F0aebE155379bb5D594381', 1030, 'APE'),
      ('Ethereum', 'ARB', 'Arbitrum', 18, '0xB50721BCf8d664c30412Cfbc6cf7a15145234ad1', 1040, 'ARB'),
      ('Ethereum', 'AXS', 'Axie Infinity', 18, '0xBB0E17EF65F82Ab018d8EDd776e8DD940327B28b', 1050, 'AXS'),
      ('Ethereum', 'BAT', 'Basic Attention', 18, '0x0D8775F648430679A709E98d2b0Cb6250d2887EF', 1060, 'BAT'),
      ('Ethereum', 'BBTC', 'Binance Wrapped BTC', 8, '0x9BE89D2a4cd102D8Fecc6BF9dA793be995C22541', 1070, 'BBTC'),
      ('Ethereum', 'CHZ', 'Chiliz', 18, '0x3506424F91fD33084466F402d5D97f05F8e3b4AF', 1080, 'CHZ'),
      ('Ethereum', 'COMP', 'Compound', 18, '0xc00e94Cb662C3520282E6f5717214004A7f26888', 1090, 'COMP'),
      ('Ethereum', 'CRV', 'Curve DAO', 18, '0xD533a949740bb3306d119CC777fa900bA034cd52', 1100, 'CRV'),
      ('Ethereum', 'DEPS', 'dEURO Protocol Share', 18, '0x103747924E74708139a9400e4Ab4BEA79FFFA380', 1110, 'DEPS'),
      ('Ethereum', 'dEURO', 'Decentralized EURO', 18, '0xbA3f535bbCcCcA2A154b573Ca6c5A49BAAE0a3ea', 1120, 'dEURO'),
      ('Ethereum', 'EURC', 'EURO Coin', 6, '0x1aBaEA1f7C830bD89Acc67eC4af516284b1bC33c', 1130, 'EURC'),
      ('Ethereum', 'FPS', 'Frankencoin Pool Share', 18, '0x1bA26788dfDe592fec8bcB0Eaff472a42BE341B2', 1140, 'FPS'),
      ('Ethereum', 'GRT', 'The Graph', 18, '0xc944E90C64B2c07662A292be6244BDf05Cda44a7', 1150, 'GRT'),
      ('Ethereum', 'kBTC', 'Kraken Wrapped Bitcoin', 8, '0x73E0C0d45E048D25Fc26Fa3159b0aA04BfA4Db98', 1160, 'kBTC'),
      ('Ethereum', 'LINK', 'Chainlink', 18, '0x514910771AF9Ca656af840dff83E8264EcF986CA', 1170, 'LINK'),
      ('Ethereum', 'MANA', 'Decentraland', 18, '0x0F5D2fB29fb7d3CFeE444a200298f468908cC942', 1180, 'MANA'),
      ('Ethereum', 'MKR', 'Maker', 18, '0x9f8F72aA9304c8B593d555F12eF6589cC3A579A2', 1190, 'MKR'),
      ('Ethereum', 'nDEPS', 'dEURO Protocol Share', 18, '0xc71104001A3CCDA1BEf1177d765831Bd1bfE8eE6', 1200, 'nDEPS'),
      ('Ethereum', 'ONDO', 'Ondo Finance', 18, '0xfAbA6f8e4a5E8Ab82F62fe7C39859FA577269BE3', 1210, 'ONDO'),
      ('Ethereum', 'POL', 'Polygon', 18, '0x455e53CBB86018Ac2B8092FdCd39d8444aFFC3F6', 1220, 'POL'),
      ('Ethereum', 'QNT', 'Quant', 18, '0x4a220E6096B25EADb88358cb44068A3248254675', 1230, 'QNT'),
      ('Ethereum', 'RPL', 'Rocket Pool', 18, '0xD33526068D116cE69F19A9ee46F0bd304F21A51f', 1240, 'RPL'),
      ('Ethereum', 'SAND', 'The Sandbox', 18, '0x3845badAde8e6dFF049820680d1F14bD3903a5d0', 1250, 'SAND'),
      ('Ethereum', 'SNX', 'Synthetix Network', 18, '0xC011a73ee8576Fb46F5E1c5751cA3B9Fe0af2a6F', 1260, 'SNX'),
      ('Ethereum', 'SUSHI', 'Sushi', 18, '0x6B3595068778DD592e39A122f4f5a5cF09C90fE2', 1270, 'SUSHI'),
      ('Ethereum', 'UNI', 'Uniswap', 18, '0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984', 1280, 'UNI'),
      ('Ethereum', 'USDC', 'USD Coin', 6, '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 1290, 'USDC'),
      ('Ethereum', 'USDT', 'Tether', 6, '0xdAC17F958D2ee523a2206206994597C13D831ec7', 1300, 'USDT'),
      ('Ethereum', 'WBTC', 'Wrapped BTC', 8, '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', 1310, 'WBTC'),
      ('Ethereum', 'WFPS', 'Wrapped Frankencoin Pool Share', 18, '0x5052D3Cc819f53116641e89b96Ff4cD1EE80B182', 1320, 'WFPS'),
      ('Ethereum', 'XAUt', 'Tether Gold', 6, '0x68749665FF8D2d112Fa859AA293F07A622782F38', 1330, 'XAUt'),
      ('Ethereum', 'ZCHF', 'Frankencoin', 18, '0xB58E61C3098d85632Df34EecfB899A1Ed80921cB', 1340, 'ZCHF'),
      ('BinanceSmartChain', '1INCH', '1Inch', 18, '0x111111111117dC0aa78b770fA6A738034120C302', 2010, '1INCH'),
      ('BinanceSmartChain', 'AAVE', 'Aave', 18, '0xfb6115445Bff7b52FeB98650C87f44907E58f802', 2020, 'AAVE'),
      ('BinanceSmartChain', 'APE', 'ApeCoin', 18, '0xC762043E211571eB34f1ef377e5e8e76914962f9', 2030, 'APE'),
      ('BinanceSmartChain', 'AXS', 'Axie Infinity', 18, '0x715D400F88C167884bbCc41C5FeA407ed4D2f8A0', 2040, 'AXS'),
      ('BinanceSmartChain', 'BAT', 'Basic Attention', 18, '0x101d82428437127bF1608F699CD651e6Abf9766E', 2050, 'BAT'),
      ('BinanceSmartChain', 'BTCB', 'Binance-Peg BTC', 18, '0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c', 2060, 'BTCB'),
      ('BinanceSmartChain', 'COMP', 'Compound', 18, '0x52CE071Bd9b1C4B00A0b92D298c512478CaD67e8', 2070, 'COMP'),
      ('BinanceSmartChain', 'ETH', 'Binance-Peg ETH', 18, '0x2170Ed0880ac9A755fd29B2688956BD959F933F8', 2080, 'ETH'),
      ('BinanceSmartChain', 'LINK', 'Chainlink', 18, '0xF8A0BF9cF54Bb92F17374d9e9A321E6a111a51bD', 2090, 'LINK'),
      ('BinanceSmartChain', 'MANA', 'Decentraland', 18, '0x26433c8127d9b4e9B71Eaa15111DF99Ea2EeB2f8', 2100, 'MANA'),
      ('BinanceSmartChain', 'MKR', 'Maker', 18, '0x5f0Da599BB2ccCfcf6Fdfd7D81743B6020864350', 2110, 'MKR'),
      ('BinanceSmartChain', 'SAND', 'The Sandbox', 18, '0x67b725d7e342d7B611fa85e859Df9697D9378B2e', 2120, 'SAND'),
      ('BinanceSmartChain', 'SNX', 'Synthetix Network', 18, '0x9Ac983826058b8a9C7Aa1C9171441191232E8404', 2130, 'SNX'),
      ('BinanceSmartChain', 'SUSHI', 'Sushi', 18, '0x947950BcC74888a40Ffa2593C5798F11Fc9124C4', 2140, 'SUSHI'),
      ('BinanceSmartChain', 'UNI', 'Uniswap', 18, '0xBf5140A22578168FD562DCcF235E5D43A02ce9B1', 2150, 'UNI'),
      ('BinanceSmartChain', 'USDC', 'Binance-Peg USD Coin', 18, '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', 2160, 'USDC'),
      ('BinanceSmartChain', 'USDT', 'Binance-Peg USDT', 18, '0x55d398326f99059fF775485246999027B3197955', 2170, 'USDT'),
      ('BinanceSmartChain', 'ZCHF', 'Frankencoin', 18, '0xD89BD06fAB624b6Bc27Cf7968Ba29EDecBd2c267', 2180, 'ZCHF'),
      ('Polygon', 'DEPS', 'dEURO Protocol Share', 18, '0x9D74De101e2a54Ad42198f37BDCCe0a0160ACacb', 3010, 'DEPS'),
      ('Polygon', 'dEURO', 'Decentralized EURO', 18, '0xC2ff25dD99e467d2589b2c26EDd270F220F14E47', 3020, 'dEURO'),
      ('Polygon', 'DGC', 'Denario Gold Coin', 8, '0xf7E2D612F1A0ce09ce9fC6FC0b59C7fD5b75042F', 3030, 'DGC'),
      ('Polygon', 'DSC', 'Denario Silver Coin', 8, '0x5D4E735784293a0A8D37761AD93C13A0DD35c7E7', 3040, 'DSC'),
      ('Polygon', 'EURS', 'STASIS EURS', 2, '0xE111178A87A3BFf0c8d18DECBa5798827539Ae99', 3050, 'EURS'),
      ('Polygon', 'SAND', 'The Sandbox', 18, '0xBbba073C31bF03b8ACf7c28EF0738DeCF3695683', 3060, 'SAND'),
      ('Polygon', 'USDC', 'USD Coin', 6, '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', 3070, 'USDC'),
      ('Polygon', 'USDC.e', 'Bridged USDC', 6, '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174', 3080, 'USDC.e'),
      ('Polygon', 'USDT', 'Tether', 6, '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', 3090, 'USDT'),
      ('Polygon', 'WBTC', 'Wrapped BTC', 8, '0x1BFD67037B42Cf73acF2047067bd4F2C47D9BfD6', 3100, 'WBTC'),
      ('Polygon', 'WFPS', 'Frankencoin Pool Share', 18, '0x54Cc50D5CC4914F0c5DA8b0581938dC590d29b3D', 3110, 'WFPS'),
      ('Polygon', 'XAUt', 'Tether Gold', 6, '0xF1815bd50389c46847f0Bda824eC8da914045D14', 3120, 'XAUt'),
      ('Polygon', 'ZCHF', 'Frankencoin', 18, '0x02567e4b14b25549331fCEe2B56c647A8bAB16FD', 3130, 'ZCHF'),
      ('Arbitrum', 'AAVE', 'Aave', 18, '0xba5DdD1f9d7F570dc94a51479a000E3BCE967196', 4010, 'AAVE'),
      ('Arbitrum', 'ARB', 'Arbitrum', 18, '0x912CE59144191C1204E64559FE8253a0e49E6548', 4020, 'ARB'),
      ('Arbitrum', 'dEURO', 'Decentralized EURO', 18, '0x5e85fAf503621830CA857a5f38B982E0cc57D537', 4030, 'dEURO'),
      ('Arbitrum', 'GMX', 'GMX', 18, '0xfc5A1A6EB076a2C7aD06eD22C90d7E710E35ad0a', 4040, 'GMX'),
      ('Arbitrum', 'GRT', 'The Graph', 18, '0x9623063377AD1B27544C965cCd7342f7EA7e88C7', 4050, 'GRT'),
      ('Arbitrum', 'LINK', 'Chainlink', 18, '0xf97f4df75117a78c1A5a0DBb814Af92458539FB4', 4060, 'LINK'),
      ('Arbitrum', 'UNI', 'Uniswap', 18, '0xFa7F8980b0f1E64A2062791cc3b0871572f1F7f0', 4070, 'UNI'),
      ('Arbitrum', 'USDC', 'USD Coin', 6, '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', 4080, 'USDC'),
      ('Arbitrum', 'USDC.e', 'Bridged USDC', 6, '0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8', 4090, 'USDC.e'),
      ('Arbitrum', 'USDT', 'Tether', 6, '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', 4100, 'USDT'),
      ('Arbitrum', 'WBTC', 'Wrapped BTC', 8, '0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f', 4110, 'WBTC'),
      ('Arbitrum', 'ZCHF', 'Frankencoin', 18, '0xB33c4255938de7A6ec1200d397B2b2F329397F9B', 4120, 'ZCHF'),
      ('Optimism', 'dEURO', 'Decentralized EURO', 18, '0x1B5F7fA46ED0F487F049C42f374cA4827d65A264', 5010, 'dEURO'),
      ('Optimism', 'USDC', 'USD Coin', 6, '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', 5020, 'USDC'),
      ('Optimism', 'USDT', 'Tether', 6, '0x94b008aA00579c1307B0EF2c499aD98a8ce58e58', 5030, 'USDT'),
      ('Optimism', 'WBTC', 'Wrapped BTC', 8, '0x68f180fcCe6836688e9084f035309E29Bf0A2095', 5040, 'WBTC'),
      ('Optimism', 'ZCHF', 'Frankencoin', 18, '0x4F8a84C442F9675610c680990EdDb2CCDDB8aB6f', 5050, 'ZCHF'),
      ('Base', 'DEPS', 'dEURO Protocol Share', 18, '0x5F674bF6d559229bDd29D642d2e0978f1E282722', 6010, 'DEPS'),
      ('Base', 'dEURO', 'Decentralized EURO', 18, '0x1B5F7fA46ED0F487F049C42f374cA4827d65A264', 6020, 'dEURO'),
      ('Base', 'USDbC', 'Bridged USDC', 6, '0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA', 6030, 'USDbC'),
      ('Base', 'USDC', 'USD Coin', 6, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 6040, 'USDC'),
      ('Base', 'ZCHF', 'Frankencoin', 18, '0x20D1c515e38aE9c345836853E2af98455F919637', 6050, 'ZCHF')
      ) AS t ("network", "symbol", "name", "decimals", "contract", "sort_order", "asset")`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Every token of Ethereum in the registry is from this migration; its coin is older.
    await queryRunner.query(`DELETE FROM "wallet_asset"
      WHERE "network_id" IN ('BinanceSmartChain', 'Polygon', 'Arbitrum', 'Optimism', 'Base')
         OR ("network_id" = 'Ethereum' AND "type" = 'token')`);
    await queryRunner.query(`DELETE FROM "wallet_asset_identity" WHERE "id" NOT IN ('BTC', 'test:BTC', 'ETH')`);
    await queryRunner.query(`DELETE FROM "wallet_network"
      WHERE "id" IN ('BinanceSmartChain', 'Polygon', 'Arbitrum', 'Optimism', 'Base')`);
  }
}
