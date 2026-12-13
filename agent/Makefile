CXX ?= g++
CXXFLAGS ?= -std=c++17 -O2 -Wall -Wno-unused-variable

bambu_agent: bambu_agent.cpp third_party/bambustudio/bambu_networking.hpp
	$(CXX) $(CXXFLAGS) -o $@ bambu_agent.cpp -ldl -pthread

clean:
	rm -f bambu_agent
.PHONY: clean
