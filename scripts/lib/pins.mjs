/**
 * The pins: exactly which published artefacts a release may contain.
 *
 * They live here, in one file, because two scripts need them and neither may be
 * the one that decides: `fetch-*` checks what it downloads against them, and
 * `make-release` checks what it is about to ship against the same constants. A
 * record written by the fetch script is evidence of what happened, not a licence:
 * if somebody edits `vendor/node.json`, the build still compares the bytes to the
 * constants below.
 *
 * Where each hash comes from:
 *   - node zip   nodejs.org's own SHASUMS256.txt for the release;
 *   - node.exe   extracted from that zip, so the two agree;
 *   - postgres   the .sha256 file EDB publishes beside the download;
 *   - the pgsql binaries are the ones inside that zip, hashed once from a
 *     verified extraction.
 */

export const NODE_PINS = {
  version: 'v22.24.0',
  zipSha256: '4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366',
  exeSha256: 'f691be7921d1e32d13307f3ed4ef16958d2ea36b69586c5a51043cbd220ca825',
}

export const POSTGRES_PINS = {
  version: '17.12-1',
  major: 17,
  url: 'https://get.enterprisedb.com/postgresql/postgresql-17.12-1-windows-x64-binaries.zip',
  zipSha256: 'a2cd8a774389347b70be7748ac4a37ef43cb6ee539c5fc3e85ae264b15e4a04c',
  /** The files a release ships, hashed from the verified zip. */
  binaries: {
    'bin/postgres.exe': '70334b2428dac81d111b4e3a6cfed01568b216e4ef3c5cc879d423a0fe69c0df',
    'bin/initdb.exe': '515eeba9d255c60b4a0eb2954d9b79f39f097694846e5df5a9bf308c578f1d8f',
    'bin/pg_ctl.exe': '833ab137ed6df021e49dfbef062783be5c1e898119f43e01440373a88a6ab998',
    'bin/psql.exe': 'defe034e42d095afead17d91619e202a851b2e66f2c2fca1eb29123059868197',
    'bin/pg_dump.exe': '64539be632194750c9846f3a22056ffd15500310d9aefae6a46fc5b48fdd9928',
    'bin/pg_isready.exe': 'f3deda8189467f7c279542e22211bc90ef77545113f6b34d39b6100e295ffb1d',
  },
}
