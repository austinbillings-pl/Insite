#!/bin/zsh -l

# Use the login environment for the same Node and GitHub CLI as a terminal.
cd "${0:A:h}/.." || exit 1
exec node --import tsx server/index.ts --production
