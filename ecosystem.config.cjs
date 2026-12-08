// PM2 config for the pipeline worker (server/index.js). Credentials are never written here: they come from
// the environment of the machine that runs it (export them, or keep them in a .env file that git ignores).
module.exports = {
  apps: [{
    name: 'local-assets',
    script: 'server/index.js',
    env: {
      REDIS_URL: process.env.REDIS_URL,
      PROD_MUX_TOKEN_ID: process.env.PROD_MUX_TOKEN_ID,
      PROD_MUX_TOKEN_SECRET: process.env.PROD_MUX_TOKEN_SECRET,
      VENUES_CONFIG: process.env.VENUES_CONFIG,
    }
  }]
}
