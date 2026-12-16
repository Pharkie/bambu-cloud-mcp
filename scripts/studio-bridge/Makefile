# Builds the add-on that is loaded into Bambu Studio for pause / resume / stop in cloud mode.
# Needs g++ (the same compiler the agent in ../../agent uses).
bridge.so: bridge.cpp
	g++ -std=c++17 -O2 -shared -fPIC -o $@ $< -ldl

.PHONY: clean
clean:
	rm -f bridge.so
