# Offline Mac checks

From the repository root, run the following with Python 3.9 or later.

```sh
python3 scripts/mac-print-preflight.py
python3 scripts/mac-print-preflight.py --plate "/path/to/sliced.3mf"
```

On macOS the default check reports whether the Studio networking library is present
and passes strict code signature verification. It also looks for a signed Bambu
Connect app in the system and user Applications folders. Set `BAMBU_STUDIO_CONFIG`
to override Studio's configuration folder. The JSON omits paths and account data.

The optional plate check runs on any platform. It checks a single sliced X2D
plate for nonempty G-code and matching metadata, including model ID `N6`.
A positive `connect_candidate` means the file can be reviewed further.
It says nothing about toolpath safety, the physical plate or permission to print.
Some [Studio CLI builds](https://github.com/bambulab/BambuStudio/issues/12870)
produce a blank model ID. Re-export from Studio and check again if this happens.
The check never rewrites the file or opens an app.

## Optional plugin version

Use only with a trusted Studio installation. With the Xcode command line tools
installed, build the small native reader and request a version.

```sh
clang++ -std=c++17 -O2 scripts/mac-plugin-version.cpp -o scripts/mac-plugin-version
python3 scripts/mac-print-preflight.py --probe
```

The reader runs under macOS sandbox-exec with network access and file writes
denied. It loads the installed library and calls only its version getter.
If the sandbox or helper is unavailable, the script reports the failure
without retrying outside the sandbox. There is no login or printer connection.
A successful load does not establish permission to send jobs.
