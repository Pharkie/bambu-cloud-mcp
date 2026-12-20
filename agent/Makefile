CXX ?= g++
CXXFLAGS ?= -std=c++17 -O2 -Wall -Wno-unused-variable

all: bambu_agent bambu_preview

bambu_agent: bambu_agent.cpp dl_compat.h third_party/bambustudio/bambu_networking.hpp
	$(CXX) $(CXXFLAGS) -o $@ bambu_agent.cpp -ldl -pthread

bambu_preview: bambu_preview.cpp dl_compat.h
	$(CXX) $(CXXFLAGS) -o $@ bambu_preview.cpp -ldl -pthread

clean:
	rm -f bambu_agent bambu_preview
.PHONY: all clean
