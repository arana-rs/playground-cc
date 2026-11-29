---
title: Alojamiento
description: Servir playground-cc 0.1 con el archivo de Compose.
sidebar:
  order: 3
---

El repositorio incluye un archivo de Docker Compose que sirve el sitio compilado
con static-web-server y nada más.

```sh
pnpm install --frozen-lockfile
pnpm --filter web build
docker compose -f deploy/compose.yaml up -d
```

- Sirve `web/dist/` en el puerto 8080 de todas las interfaces. `PLAYGROUND_PORT`
  cambia el puerto; detrás de un proxy inverso propio, define
  `PLAYGROUND_HOST_IP=127.0.0.1` para que solo el proxy llegue a él.
- El contenedor corre como un usuario sin privilegios, con el sistema de archivos
  de solo lectura y sin capabilities. La imagen está fijada por digest.
- Su configuración es `deploy/static-web-server.toml`. Envía los headers de
  seguridad (una Content-Security-Policy estricta, `X-Content-Type-Options`,
  `Referrer-Policy` y `Cross-Origin-Opener-Policy`) en cada respuesta, también en
  los 404, y `Cache-Control: no-cache`, así que una versión nueva se ve en la
  siguiente carga. El listado de directorios y los archivos ocultos están
  desactivados.
- TLS, el nombre de dominio y HSTS quedan de tu parte, en tu proxy. Sirve el
  playground en un origen propio: nada más en el mismo esquema, host y puerto.

## Código fuente (AGPL)

El menú de ajustes enlaza al código fuente del build. Por defecto apunta al
repositorio oficial en el tag de la versión. Si sirves un build modificado,
define `VITE_SOURCE_URL` con su código exacto al compilarlo, como exige la AGPL:

```sh
VITE_SOURCE_URL=https://example.org/tu/fork pnpm --filter web build
```
