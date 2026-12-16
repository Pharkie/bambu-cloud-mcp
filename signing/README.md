# Command signing

Bambu printers accept pause, resume and stop only when the command carries a signature made with a
Bambu application certificate that the printer trusts. This folder holds the one-time setup that
gives the MCP server such a certificate and key, so it can sign commands itself.

- `setup.py` (`npm run setup:signing`) recovers the certificate chain, the revocation list and the
  key from the Bambu Studio installed on this computer, and stores them in `~/.bambu-mcp/signing`
  where only your user can read them. Nothing from there is printed or sent anywhere.
- `open-bamboo-networking/` contains two unmodified tools from
  [ClusterM/open-bamboo-networking](https://github.com/ClusterM/open-bamboo-networking)
  (`tools/fetch_slicer_credentials.py` and `tools/extract_key_from_dump.py`, commit `09e98c8f`),
  which do the recovery from a memory image. Their licence file is included.

## Licence

Everything in this folder is AGPL-3.0, like `agent/`. The rest of the server is MIT.
