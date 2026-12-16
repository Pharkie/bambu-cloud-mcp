#!/usr/bin/env python3
"""Check a sliced plate without extracting any files or talking to a printer."""
import json
import math
import re
import sys
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path


def validate(file, plate):
    if not Path(file).is_file() or Path(file).suffix.lower() != '.3mf':
        raise ValueError('Choose an existing sliced .3mf file.')
    with zipfile.ZipFile(file) as archive:
        plates = {}
        for entry in archive.infolist():
            match = re.fullmatch(r'Metadata/plate_([1-9][0-9]*)\.gcode', entry.filename)
            if match:
                idx = int(match[1])
                if idx in plates:
                    raise ValueError(f'Archive contains duplicate G-code for plate {idx}.')
                plates[idx] = entry
        if plate not in plates:
            choices = ', '.join(map(str, sorted(plates))) or 'none'
            raise ValueError(f'Plate {plate} is not sliced. Sliced plates: {choices}.')
        with archive.open(plates[plate]) as stream:
            if not stream.read(4096).strip():
                raise ValueError(f'Plate {plate} G-code is empty.')
        try:
            info = archive.getinfo('Metadata/slice_info.config')
        except KeyError:
            return {}
        if info.file_size > 2_000_000:
            raise ValueError('Slice metadata is unexpectedly large.')
        for node in ET.fromstring(archive.read(info)).findall('plate'):
            meta = {item.get('key'): item.get('value') for item in node.findall('metadata')}
            if meta.get('index') != str(plate):
                continue
            if meta.get('outside') == 'true':
                raise ValueError(f'Slicer reports objects outside the print area on plate {plate}.')
            entries = node.findall('filament')
            if len(entries) > 1:
                raise ValueError('This tool maps only one AMS filament. Use Bambu Studio for a multi-filament plate.')
            if entries and entries[0].get('id') != '1':
                raise ValueError('This tool maps filament 1 only; the selected plate uses a different filament ID.')
            filament = entries[0] if entries else ET.Element('filament')
            try:
                grams = float(filament.get('used_g', ''))
                if not math.isfinite(grams) or grams <= 0:
                    grams = None
            except ValueError:
                grams = None
            return {'model_id': meta.get('printer_model_id') or '',
                    'filament_type': filament.get('type', ''),
                    'filament_color': filament.get('color', ''), 'estimated_g': grams}
        return {}


if __name__ == '__main__':
    try:
        print(json.dumps(validate(sys.argv[1], int(sys.argv[2]))))
    except (ValueError, OSError, RuntimeError, ET.ParseError, zipfile.BadZipFile, NotImplementedError) as error:
        print(f'Invalid sliced file: {error}', file=sys.stderr)
        sys.exit(1)
