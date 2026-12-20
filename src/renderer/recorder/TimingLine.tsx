import React from 'react';
import { Box, Checkbox, FormControlLabel, Tooltip } from '@mui/material';
import {
  GuideColor,
  guideColorValues,
  useGuideColor,
  useRecordingProps,
} from './RecorderData';

const guideColors: GuideColor[] = ['white', 'black', 'red', 'green'];

/** Small colour swatches for the timing line; the selected one is ringed. */
const GuideColorPicker: React.FC = () => {
  const [guideColor, setGuideColor] = useGuideColor();
  return (
    <Box sx={{ display: 'flex', gap: 0.75 }}>
      {guideColors.map((color) => (
        <Tooltip key={color} title={`Timing line ${color}`}>
          <Box
            component="button"
            type="button"
            aria-label={`Timing line ${color}`}
            aria-pressed={guideColor === color}
            onClick={() => setGuideColor(color)}
            sx={{
              width: 16,
              height: 16,
              p: 0,
              borderRadius: '3px',
              cursor: 'pointer',
              bgcolor: guideColorValues[color],
              border: '1px solid',
              borderColor: 'grey.500',
              outline: guideColor === color ? '2px solid' : 'none',
              outlineColor: 'primary.main',
              outlineOffset: '1px',
            }}
          />
        </Tooltip>
      ))}
    </Box>
  );
};

const TimingLine = () => {
  const [recordingProps, setRecordingProps] = useRecordingProps();
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
      <FormControlLabel
        control={
          <Checkbox
            checked={!!recordingProps.showFinishGuide}
            onChange={() =>
              setRecordingProps({
                ...recordingProps,
                showFinishGuide: !recordingProps.showFinishGuide,
              })
            }
            size="small"
          />
        }
        label="Show timing line"
        sx={{ m: 0 }}
      />
      <GuideColorPicker />
    </Box>
  );
};
export default TimingLine;
