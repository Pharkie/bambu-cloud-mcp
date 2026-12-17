#!/usr/bin/env python3
"""Check a sliced plate without extracting any files or talking to a printer."""
import json
import math
import re
import sys
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path


def describe(filament):
    """One filament the plate uses; id is the 1-based project filament number, as in Bambu Studio."""
    try:
        grams = float(filament.get('used_g', ''))
        if not math.isfinite(grams) or grams <= 0:
            grams = None
    except ValueError:
        grams = None
    raw = filament.get('id', '')
    return {'id': int(raw) if re.fullmatch(r'[1-9][0-9]{0,2}', raw) else None,
            'type': filament.get('type', ''), 'color': filament.get('color', ''), 'used_g': grams}


def filament_count(archive, used):
    """Project filaments (Studio sends one AMS mapping entry per project filament, used or not)."""
    try:
        info = archive.getinfo('Metadata/project_settings.config')
        if info.file_size <= 20_000_000:
            colours = json.loads(archive.read(info)).get('filament_colour')
            if isinstance(colours, list) and len(colours) >= used:
                return len(colours)
    except (KeyError, ValueError, AttributeError):
        pass
    return used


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
            filaments = [describe(entry) for entry in node.findall('filament')]
            ids = [entry['id'] for entry in filaments]
            if None in ids or len(set(ids)) != len(ids):
                raise ValueError(f'Slicer lists invalid or repeated filament IDs on plate {plate}.')
            single = filaments[0] if len(filaments) == 1 else {}
            return {'model_id': meta.get('printer_model_id') or '',
                    'filament_type': single.get('type', ''),
                    'filament_color': single.get('color', ''), 'estimated_g': single.get('used_g'),
                    'filaments': filaments, 'filament_count': filament_count(archive, max(ids, default=0))}
        return {}


if __name__ == '__main__':
    try:
        print(json.dumps(validate(sys.argv[1], int(sys.argv[2]))))
    except (ValueError, OSError, RuntimeError, ET.ParseError, zipfile.BadZipFile, NotImplementedError) as error:
        print(f'Invalid sliced file: {error}', file=sys.stderr)
        sys.exit(1)
