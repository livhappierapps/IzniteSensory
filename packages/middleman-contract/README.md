# Middleman Integration Contract (`packages/middleman-contract`)

Contract boundary only. Middlemain's app-side mic clients (`bridgeSession.ts`, `CouncilContext.tsx`, `AisAndEarsContext.tsx`) live in the separate `livhappierapps/middlemain` repository.

This repository owns the server-side bridge endpoints in `services/engine/src/routes/bridge.ts` (`POST /api/bridge/session`, `POST /api/bridge/session/:id/renew`, WebSocket `/api/grok-live`, `POST /api/music-analyze`, `POST /api/grok-vision`).
