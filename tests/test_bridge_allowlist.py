"""The allow list in scripts/studio-bridge/bridge.cpp decides what the add-on will send.

It is C++ inside a library that only runs inside Bambu Studio, so this test pulls the rule out of the
source, compiles it on its own and runs known-good and known-bad messages through it. A rule that
refuses everything looks the same as a rule that works unless both kinds are tried.
"""
import pathlib
import subprocess
import tempfile
import unittest

SOURCE = pathlib.Path(__file__).resolve().parents[1] / "scripts" / "studio-bridge" / "bridge.cpp"

HARNESS = r"""
#include <cstdio>
#include <cstring>
#include <string>
@@RULE@@
int main() {
  const char *tests[] = {
    "{\"print\":{\"sequence_id\":\"12\",\"command\":\"pause\",\"param\":\"\"}}",
    "{\"print\":{\"sequence_id\":\"940123\",\"command\":\"resume\",\"param\":\"\"}}",
    "{\"print\":{\"sequence_id\":\"5\",\"command\":\"stop\",\"param\":\"\"}}",
    "{\"pushing\":{\"sequence_id\":\"35159\",\"command\":\"pushall\",\"version\":1,\"push_target\":1}}",
    "{\"print\":{\"sequence_id\":\"1\",\"command\":\"gcode_line\",\"param\":\"M104 S0\"}}",
    "{\"print\":{\"sequence_id\":\"1\",\"command\":\"stop\",\"param\":\"M104 S0\"}}",
    "{\"print\":{\"sequence_id\":\"1\",\"command\":\"pushall\",\"param\":\"\"}}",
    "{\"pushing\":{\"sequence_id\":\"1\",\"command\":\"pushall\",\"version\":1,\"push_target\":2}}",
    "{\"system\":{\"command\":\"get_access_code\",\"sequence_id\":\"1\"}}",
    "{\"print\":{\"sequence_id\":\"1\",\"command\":\"stop\",\"param\":\"\",\"command\":\"pause\"}}",
    "{}",
    "",
  };
  for (auto t : tests) printf("%d\n", (int)allowed(std::string(t)));
  return 0;
}
"""


class BridgeAllowList(unittest.TestCase):
    def test_valid_messages_pass_and_everything_else_is_refused(self):
        source = SOURCE.read_text(encoding="utf-8")
        start = source.index("// True when json is exactly")
        end = source.index("typedef int (*FnSendMessage)")
        expected = [1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0]
        self.assertEqual(len(expected), 12)
        with tempfile.TemporaryDirectory() as tmp:
            cpp = pathlib.Path(tmp) / "harness.cpp"
            exe = pathlib.Path(tmp) / "harness"
            cpp.write_text(HARNESS.replace("@@RULE@@", source[start:end]), encoding="utf-8")
            subprocess.run(["g++", "-std=c++17", "-o", str(exe), str(cpp)], check=True, capture_output=True)
            out = subprocess.run([str(exe)], check=True, capture_output=True, text=True).stdout.split()
        self.assertEqual([int(v) for v in out], expected)


if __name__ == "__main__":
    unittest.main()
