#!/bin/sh
# Waits up to 20 minutes for Docker (`docker`), or for the stack's app container to be healthy (`app`).
# The container's name is the one Docker Compose gives it; podman-compose has not been tried.
case "$1" in
  docker) n=120; while [ $n -gt 0 ]; do docker info >/dev/null 2>&1 && exit 0; n=$((n-1)); sleep 5; done ;;
  app) n=120; while [ $n -gt 0 ]; do docker ps --format '{{.Names}} {{.Status}}' | grep -q '^mongodbot-app-1 .*(healthy)' && exit 0; n=$((n-1)); sleep 10; done ;;
esac
exit 1
