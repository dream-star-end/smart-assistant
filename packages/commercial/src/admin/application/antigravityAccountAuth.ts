import { bindAntigravityAccountAuth } from '../antigravityAccountAuth.js'
import {
  ANTIGRAVITY_OAUTH_AUTH_ENDPOINT,
  ANTIGRAVITY_OAUTH_CLIENT_ID,
  ANTIGRAVITY_OAUTH_REDIRECT_URI,
  ANTIGRAVITY_OAUTH_SCOPES,
  exchangeAntigravityAuthCode,
  fetchAntigravityAccountEmail,
  upsertAntigravityAccount,
} from '../../account-pool/antigravityOAuth.js'

export const { startAntigravityAccountAuth, completeAntigravityAccountAuth, _resetAntigravityAccountAuthForTests } =
  bindAntigravityAccountAuth({
    ANTIGRAVITY_OAUTH_AUTH_ENDPOINT,
    ANTIGRAVITY_OAUTH_CLIENT_ID,
    ANTIGRAVITY_OAUTH_REDIRECT_URI,
    ANTIGRAVITY_OAUTH_SCOPES,
    exchangeAntigravityAuthCode,
    fetchAntigravityAccountEmail,
    upsertAntigravityAccount,
  })
