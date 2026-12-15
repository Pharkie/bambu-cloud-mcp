# Compatibility and support

- **Linux + X1:** MCP server's slice, preview, submit, monitor and SD-card snapshot workflow has been tested with Bambu Studio 02.08.02.61 and X1 firmware 01.11 in cloud mode. Pause, resume and stop are not supported by this server in cloud mode; use Handy or the printer screen.
- **Apple Silicon + H2S (community report):** [dethpickle](https://github.com/abdel-darwish-27/bambu-cloud-mcp/issues/2#issuecomment-7722458112) verified status, AMS readout, history, firmware, chamber light and SD access with a cut-down native helper, not the full MCP server. The [SD snapshot script](https://github.com/abdel-darwish-27/bambu-cloud-mcp/issues/2#issuecomment-7723697752) worked three times mid-print; live stream access returned 403. Second chamber light control is not yet verified.
- **macOS slicing and print start:** The [community CLI test](https://github.com/abdel-darwish-27/bambu-cloud-mcp/issues/1#issuecomment-7724834454) sliced successfully with Studio closed. A direct cloud start returned `-26` (software signing rejection). No successful end-to-end Mac print has been reported. Do not edit printer model metadata to force a job through.

When reporting an issue, include the OS, printer model, firmware, Bambu Studio version, networking plugin version (if known), printer mode, tool name and error code. Note whether you used the full MCP server or a helper. Don't include access codes, tokens, raw Studio configuration, serial numbers or personal print history.

Bambu's [Local Server SDK](https://wiki.bambulab.com/en/software/third-party-integration) requires partner approval. Its public docs list pause and resume; stop and use with Handy while an X1 remains in cloud mode are not verified. No SDK credentials or integration are bundled.
