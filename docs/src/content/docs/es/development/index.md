---
title: Compilar y probar
description: Compilar y probar playground-cc 0.1.
sidebar:
  order: 1
---

playground-cc es un workspace de pnpm con tres paquetes: `engine/` (el motor de
C), `web/` (el sitio) y `docs/` (este sitio). Necesitas Node 24 o posterior, la
versión de pnpm que nombra el workspace (`packageManager` en `package.json`), y
Docker para los tests de extremo a extremo y el oráculo.

## Comandos

Desde la raíz del repositorio:

```sh
pnpm install --frozen-lockfile
pnpm check                  # todo lo que ejecuta la CI
pnpm --filter web dev       # el sitio desde el código, en localhost
pnpm --filter web build     # el sitio estático en web/dist/, tras comprobar licencias
pnpm --filter web e2e       # el build, y luego los tests de extremo a extremo sobre él
pnpm --filter docs dev      # este sitio, en http://localhost:4321/playground-cc/
pnpm --filter docs build    # este sitio en docs/dist/
```

`pnpm check` ejecuta Biome, la comprobación de TypeScript, todos los tests, el
build con su comprobación de licencias, los tests de extremo a extremo y la
comprobación de enlaces del spec. Debe pasar antes de dar un cambio por hecho.

## Tests

- **Tests unitarios** (Vitest) del motor y del sitio.
- **Tests de oráculo**: programas en C cuya salida y estado de salida esperados
  vienen de GCC y Clang. `pnpm --filter engine oracle:generate` los regenera en
  un contenedor con GCC 14 y Clang 19, compilando cada programa con `-O0` y `-O2`
  y con sanitizers; las compilaciones deben coincidir.
- **Tests del motor**: programas con su salida y diagnóstico esperados, al menos
  uno por cada diagnóstico.
- **Robustez**: programas aleatorios y mutados que siempre deben terminar con una
  salida o un diagnóstico. `ROBUSTNESS_RUNS` y `ROBUSTNESS_SEED` cambian cuántos
  y cuáles.
- **Tests de extremo a extremo** (Playwright, Chromium) sobre el build de
  producción servido por el archivo de Compose, con sus headers de seguridad; una
  violación de la CSP los hace fallar.

La CI los ejecuta todos en cada push, y regenera los resultados del oráculo
cuando cambian los programas o la imagen de compiladores.

## Licencias

El build comprueba la licencia de cada paquete del bundle contra
`web/license-allowlist.json`, y falla con cualquier otra. Escribe `LICENSE.txt` y
`THIRD-PARTY-LICENSES.txt` junto a la página. playground-cc tiene licencia AGPL,
versión 3 o posterior.
