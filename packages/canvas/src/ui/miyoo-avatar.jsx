// @ts-check
import React, { useEffect, useId, useRef, useState } from 'react';
import { AnimatePresence, motion, useMotionValue, useReducedMotion, useSpring, useTransform } from './motion';
import { VOICE_BAR_TRANSITIONS, computeVoiceBars } from './voice-bars-model.mjs';
import { VoiceBarRects } from './voice-bars';

export const grayscaleTokens = /** @type {Record<string, any>} */ ({
  light: {
    g1: '#ECE6DF',
    g2: '#D6CEC5',
    g3: '#A398A6',
    g4: '#6E6275',
    g5: '#3D3342',
    hole: '#FAF8F5',
  },
  dark: {
    g1: '#2C2432',
    g2: '#3D3342',
    g3: '#6E6275',
    g4: '#A398A6',
    g5: '#EAE4DC',
    hole: '#221C26',
  },
});

export const markPaths = {
  capsuleCompound: "M65.125,222.8445 C64.4375,222.79275 62.46875,222.5785 60.75,222.36825 C59.03125,222.158 57.0625,221.92325 56.375,221.84675 C54.85725,221.678 50.43025,220.863 48.375,220.37425 C47.55,220.178 45.6375,219.72575 44.125,219.3695 C41.47875,218.74575 39.09725,218.0575 37.25,217.38275 C34.71175,216.45575 33.23975,215.877 32,215.31925 C30.314,214.56075 28.433,213.6175 27.19175,212.90825 C25.36,211.8615 22.34675,209.88575 20.618,208.598 C19.65175,207.87825 17.85175,206.39375 16.618,205.2995 C15.38425,204.205 13.24775,202.0305 11.87,200.46725 C10.49225,198.904 8.847,196.8375 8.21375,195.875 C7.5805,194.9125 6.67925,193.45 6.21075,192.625 C5.74225,191.8 4.938,190.19575 4.42375,189.05975 C3.482,186.98 2.4125,183.8985 1.6695,181.125 C1.4485,180.3 1.0105,178.44375 0.69625,177 C0.16975,174.581 0.125,173.767 0.12575,166.625 C0.1265,159.4255 0.1685,158.67975 0.71675,156.125 C1.0415,154.6125 1.58875,152.41875 1.933,151.25 C2.27725,150.08125 2.7565,148.45 2.998,147.625 C3.5015,145.90575 4.961,142.2875 5.72875,140.855 C6.0155,140.32 6.25,139.8075 6.25,139.716 C6.25,139.4515 9.2655,134.24525 10.17475,132.94 C10.6285,132.28825 11,131.69375 11,131.61875 C11,131.44025 14.06225,127.2275 15.3565,125.625 C15.91175,124.9375 16.70575,123.99275 17.1205,123.5255 C18.5705,121.89325 20.882,119.392 21.7545,118.512 C22.238,118.02425 23.91,116.41 25.4695,114.92525 C28.19975,112.32575 32.15475,109.03 36.38675,105.82725 C37.493,104.99 40.418,102.96125 42.88675,101.319 C45.35525,99.67675 49.26725,97.1895 51.58025,95.7915 C53.893,94.39375 55.83775,93.25 55.90175,93.25 C55.96575,93.25 57.16725,92.60175 58.5715,91.80925 C61.04375,90.4145 64.6475,88.5955 68,87.0505 C71.283,85.53725 78.1745,82.54425 79.875,81.89275 C81.66425,81.2075 84.05175,80.3215 86.5,79.43475 C87.25625,79.161 88.26875,78.792 88.75,78.61475 C90.117,78.11175 91.58675,77.641 96.75,76.0525 C97.64375,75.7775 99.1625,75.30925 100.125,75.01175 C101.0875,74.7145 102.49375,74.323 103.25,74.142 C104.00625,73.961 105.35625,73.62125 106.25,73.38725 C110.1255,72.3725 110.72175,72.2265 112.5,71.85725 C113.53125,71.64325 115.3875,71.2455 116.625,70.97325 C117.8625,70.70125 119.94375,70.31175 121.25,70.10775 C122.55625,69.904 123.801,69.68275 124.016,69.6165 C124.4725,69.4755 131.16375,68.5905 134.25,68.26275 C141.4465,67.4985 143.98975,67.37525 152.5,67.37725 C159.3705,67.37875 162.73675,67.489 166.125,67.82325 C168.6,68.0675 171.1875,68.37775 171.875,68.51275 C172.5625,68.64775 174.1375,68.921 175.375,69.12 C176.6125,69.31875 178.13125,69.61125 178.75,69.76975 C183.29225,70.93425 188.05375,72.4555 191.75,73.9235 C193.33125,74.55125 195.69375,75.63075 197,76.32225 C199.3765,77.58025 203.35525,80.03875 205.53275,81.59425 C207.13675,82.74025 211.38775,86.44775 212.77575,87.9115 C213.981,89.18225 216.46275,92.2925 218.06875,94.54475 C218.58775,95.2725 219.84325,97.55725 220.85825,99.6215 C221.91775,101.7755 223.183,104.8665 223.82775,106.875 C224.44575,108.8 225.12375,110.99375 225.3345,111.75 C225.54525,112.50625 225.788,113.6875 225.874,114.375 C225.96,115.0625 226.18525,116.69375 226.37425,118 C226.56325,119.30625 226.7895,122.175 226.87675,124.375 C226.9665,126.634 226.92175,129.572 226.7735,131.125 C226.39625,135.0815 225.8115,139.33625 225.3475,141.5 C224.63625,144.81725 223.08775,149.76425 221.63025,153.375 C221.13075,154.6125 220.493,156.13125 220.213,156.75 C219.933,157.36875 219.0705,159.161 218.29625,160.73275 C217.52175,162.3045 215.90375,165.06075 214.70025,166.85775 C213.49675,168.65475 212.15575,170.63125 211.72025,171.25 C209.92125,173.8055 207.67825,176.34875 203.76325,180.2715 C201.48725,182.55225 198.49875,185.376 197.122,186.5465 C195.7455,187.717 193.32675,189.605 191.747,190.742 C190.1675,191.87925 187.6375,193.619 186.125,194.60825 C184.6125,195.59775 181.68075,197.37375 179.60975,198.55525 C175.843,200.7045 170.71525,203.278 166.25,205.26025 C163.4845,206.48775 158.815,208.39075 157.375,208.877 C156.825,209.06275 154.96875,209.712 153.25,210.31975 C147.405,212.3865 145.87275,212.8805 140.625,214.39 C139.159,214.8115 136.93175,215.3895 135,215.8495 C134.24375,216.0295 133.175,216.303 132.625,216.45725 C129.60825,217.3025 125.12525,218.2505 118.25,219.4965 C116.66875,219.783 114.475,220.1815 113.375,220.38175 C110.3845,220.92625 104.52875,221.69075 101,221.99725 C99.28125,222.1465 97.2,222.383 96.375,222.5225 C95.526,222.666 88.68975,222.81125 80.625,222.85725 C72.7875,222.90175 65.8125,222.896 65.125,222.8445 Z M89,191.2755 C90.30625,190.97175 92.1625,190.44325 93.125,190.10125 C94.0875,189.75925 96,188.9305 97.375,188.25975 C98.75,187.58875 100.83125,186.397 102,185.61125 C103.16875,184.8255 104.739,183.66325 105.4895,183.02875 C106.24,182.39425 107.55025,181.14375 108.40125,180.25 C109.25225,179.35625 110.4475,178.00625 111.0575,177.25 C111.6675,176.49375 112.59025,175.2695 113.10825,174.52975 C114.10725,173.10225 115.538,170.3525 116.57125,167.875 C117.69325,165.1835 118.8125,161.17625 119.15425,158.625 C119.3385,157.25 119.4895,154.8875 119.49,153.375 C119.4905,151.8625 119.32725,149.475 119.1275,148.06975 C118.92775,146.66425 118.5395,144.6335 118.2645,143.55675 C117.98975,142.48025 117.35925,140.59275 116.86375,139.36225 C116.36825,138.13175 115.6125,136.50625 115.1845,135.75 C113.6745,133.08275 111.85125,130.628 109.716,128.387 C108.5285,127.14075 106.64125,125.462 105.52225,124.6565 C104.40325,123.85075 102.18725,122.532 100.598,121.72575 C99.0085,120.91975 96.67675,119.9315 95.4165,119.53025 C94.15625,119.12875 92.225,118.6205 91.125,118.40075 C90.025,118.18075 87.592,117.89325 85.718,117.7615 C83.50075,117.60575 81.23125,117.60925 79.218,117.77125 C77.517,117.9085 75.39375,118.18725 74.5,118.391 C73.60625,118.59475 71.975,119.0545 70.875,119.41275 C69.775,119.771 67.6375,120.66625 66.125,121.40175 C64.6125,122.1375 62.31625,123.4245 61.02225,124.2615 C59.72825,125.09875 57.85825,126.44675 56.86675,127.25675 C55.87525,128.067 54.1375,129.71875 53.0055,130.9275 C51.87325,132.136 50.1265,134.3625 49.1235,135.875 C48.1205,137.3875 46.8625,139.525 46.328,140.625 C45.79325,141.725 45.0605,143.46875 44.6995,144.5 C44.33825,145.53125 43.78025,147.3875 43.459,148.625 C42.92975,150.664 42.8755,151.4025 42.881,156.5 C42.88675,161.83375 42.9225,162.25775 43.573,164.6885 C43.95025,166.09825 44.43825,167.67325 44.65725,168.1885 C44.87625,168.7035 45.19975,169.4625 45.3765,169.875 C46.1525,171.6885 47.4,174.003 48.448,175.57375 C49.0715,176.508 50.3925,178.1955 51.38375,179.32375 C52.375,180.452 54.016,182.07925 55.0305,182.93975 C56.045,183.80025 57.55,184.969 58.375,185.5365 C59.2,186.10425 61.3375,187.2715 63.125,188.1305 C64.9125,188.98925 67.275,189.9855 68.375,190.34425 C69.475,190.703 71.3875,191.219 72.625,191.491 C74.58575,191.922 75.63,191.97525 80.75,191.90675 C85.74075,191.84 86.9825,191.745 89,191.2755 Z M166.7095,161.38025 C168.251,161.177 170.325,160.7715 171.3185,160.47925 C172.312,160.187 173.85625,159.665 174.75,159.3195 C176.603,158.603 179.5175,157.14875 180.6235,156.38925 C181.97325,155.46175 185.0985,152.91625 186.4625,151.63325 C187.8305,150.3465 190.486,147.0685 191.43125,145.5 C192.50375,143.72025 193.81275,141.0855 194.2885,139.75 C194.55775,138.99375 195.00025,137.5875 195.2715,136.625 C195.543,135.6625 195.997,133.24375 196.2805,131.25 C196.77725,127.754 196.7815,127.4915 196.39525,123.875 C196.175,121.8125 195.73,119.16875 195.406,118 C195.082,116.83125 194.3845,114.91875 193.856,113.75 C193.32725,112.58125 192.71,111.34375 192.48425,111 C192.25825,110.65625 191.52525,109.53125 190.85525,108.5 C190.18525,107.46875 188.45325,105.43925 187.006,103.98975 C185.559,102.5405 183.475,100.75825 182.375,100.0295 C181.275,99.30075 179.25,98.1655 177.875,97.507 C176.5,96.8485 174.5875,96.05725 173.625,95.74875 C172.6625,95.44025 170.91875,94.964 169.75,94.6905 C168.35575,94.364 166.3355,94.15 163.875,94.068 C160.71875,93.96275 159.65,94.02975 157.125,94.49125 C155.475,94.793 153.17925,95.3725 152.02325,95.77925 C150.8675,96.186 149.0675,96.923 148.02325,97.41675 C146.97925,97.9105 145,99.055 143.625,99.96 C142.04725,100.99825 140.24,102.502 138.72625,104.036 C137.40675,105.373 135.6465,107.46075 134.8145,108.6755 C133.9825,109.8905 132.83575,111.8085 132.26625,112.93775 C131.69675,114.06725 130.966,115.6965 130.64225,116.55825 C130.31875,117.42 129.7965,119.30625 129.482,120.75 C128.992,122.9985 128.909,124.11025 128.9025,128.5 C128.89575,133.27475 128.94075,133.79625 129.56275,136.132 C129.93,137.51075 130.626,139.61975 131.10925,140.8185 C131.5925,142.017 132.45625,143.87025 133.02875,144.9365 C133.60125,146.00275 134.8335,147.8945 135.767,149.1405 C136.7005,150.3865 138.23175,152.11825 139.16975,152.9885 C140.10775,153.859 141.71875,155.13225 142.75,155.8185 C144.86025,157.22225 148.719,159.25 149.2805,159.25 C149.48375,159.25 149.75675,159.3505 149.8875,159.4735 C150.018,159.5965 151.10125,159.99125 152.29425,160.351 C153.4875,160.71075 155.45625,161.15975 156.66925,161.349 C157.8825,161.53825 160.00725,161.706 161.391,161.7215 C162.77475,161.73725 165.168,161.58375 166.7095,161.38025 Z",
  viewportLeft: "M89,191.2755 C90.30625,190.97175 92.1625,190.44325 93.125,190.10125 C94.0875,189.75925 96,188.9305 97.375,188.25975 C98.75,187.58875 100.83125,186.397 102,185.61125 C103.16875,184.8255 104.739,183.66325 105.4895,183.02875 C106.24,182.39425 107.55025,181.14375 108.40125,180.25 C109.25225,179.35625 110.4475,178.00625 111.0575,177.25 C111.6675,176.49375 112.59025,175.2695 113.10825,174.52975 C114.10725,173.10225 115.538,170.3525 116.57125,167.875 C117.69325,165.1835 118.8125,161.17625 119.15425,158.625 C119.3385,157.25 119.4895,154.8875 119.49,153.375 C119.4905,151.8625 119.32725,149.475 119.1275,148.06975 C118.92775,146.66425 118.5395,144.6335 118.2645,143.55675 C117.98975,142.48025 117.35925,140.59275 116.86375,139.36225 C116.36825,138.13175 115.6125,136.50625 115.1845,135.75 C113.6745,133.08275 111.85125,130.628 109.716,128.387 C108.5285,127.14075 106.64125,125.462 105.52225,124.6565 C104.40325,123.85075 102.18725,122.532 100.598,121.72575 C99.0085,120.91975 96.67675,119.9315 95.4165,119.53025 C94.15625,119.12875 92.225,118.6205 91.125,118.40075 C90.025,118.18075 87.592,117.89325 85.718,117.7615 C83.50075,117.60575 81.23125,117.60925 79.218,117.77125 C77.517,117.9085 75.39375,118.18725 74.5,118.391 C73.60625,118.59475 71.975,119.0545 70.875,119.41275 C69.775,119.771 67.6375,120.66625 66.125,121.40175 C64.6125,122.1375 62.31625,123.4245 61.02225,124.2615 C59.72825,125.09875 57.85825,126.44675 56.86675,127.25675 C55.87525,128.067 54.1375,129.71875 53.0055,130.9275 C51.87325,132.136 50.1265,134.3625 49.1235,135.875 C48.1205,137.3875 46.8625,139.525 46.328,140.625 C45.79325,141.725 45.0605,143.46875 44.6995,144.5 C44.33825,145.53125 43.78025,147.3875 43.459,148.625 C42.92975,150.664 42.8755,151.4025 42.881,156.5 C42.88675,161.83375 42.9225,162.25775 43.573,164.6885 C43.95025,166.09825 44.43825,167.67325 44.65725,168.1885 C44.87625,168.7035 45.19975,169.4625 45.3765,169.875 C46.1525,171.6885 47.4,174.003 48.448,175.57375 C49.0715,176.508 50.3925,178.1955 51.38375,179.32375 C52.375,180.452 54.016,182.07925 55.0305,182.93975 C56.045,183.80025 57.55,184.969 58.375,185.5365 C59.2,186.10425 61.3375,187.2715 63.125,188.1305 C64.9125,188.98925 67.275,189.9855 68.375,190.34425 C69.475,190.703 71.3875,191.219 72.625,191.491 C74.58575,191.922 75.63,191.97525 80.75,191.90675 C85.74075,191.84 86.9825,191.745 89,191.2755 Z",
  viewportRight: "M166.7095,161.38025 C168.251,161.177 170.325,160.7715 171.3185,160.47925 C172.312,160.187 173.85625,159.665 174.75,159.3195 C176.603,158.603 179.5175,157.14875 180.6235,156.38925 C181.97325,155.46175 185.0985,152.91625 186.4625,151.63325 C187.8305,150.3465 190.486,147.0685 191.43125,145.5 C192.50375,143.72025 193.81275,141.0855 194.2885,139.75 C194.55775,138.99375 195.00025,137.5875 195.2715,136.625 C195.543,135.6625 195.997,133.24375 196.2805,131.25 C196.77725,127.754 196.7815,127.4915 196.39525,123.875 C196.175,121.8125 195.73,119.16875 195.406,118 C195.082,116.83125 194.3845,114.91875 193.856,113.75 C193.32725,112.58125 192.71,111.34375 192.48425,111 C192.25825,110.65625 191.52525,109.53125 190.85525,108.5 C190.18525,107.46875 188.45325,105.43925 187.006,103.98975 C185.559,102.5405 183.475,100.75825 182.375,100.0295 C181.275,99.30075 179.25,98.1655 177.875,97.507 C176.5,96.8485 174.5875,96.05725 173.625,95.74875 C172.6625,95.44025 170.91875,94.964 169.75,94.6905 C168.35575,94.364 166.3355,94.15 163.875,94.068 C160.71875,93.96275 159.65,94.02975 157.125,94.49125 C155.475,94.793 153.17925,95.3725 152.02325,95.77925 C150.8675,96.186 149.0675,96.923 148.02325,97.41675 C146.97925,97.9105 145,99.055 143.625,99.96 C142.04725,100.99825 140.24,102.502 138.72625,104.036 C137.40675,105.373 135.6465,107.46075 134.8145,108.6755 C133.9825,109.8905 132.83575,111.8085 132.26625,112.93775 C131.69675,114.06725 130.966,115.6965 130.64225,116.55825 C130.31875,117.42 129.7965,119.30625 129.482,120.75 C128.992,122.9985 128.909,124.11025 128.9025,128.5 C128.89575,133.27475 128.94075,133.79625 129.56275,136.132 C129.93,137.51075 130.626,139.61975 131.10925,140.8185 C131.5925,142.017 132.45625,143.87025 133.02875,144.9365 C133.60125,146.00275 134.8335,147.8945 135.767,149.1405 C136.7005,150.3865 138.23175,152.11825 139.16975,152.9885 C140.10775,153.859 141.71875,155.13225 142.75,155.8185 C144.86025,157.22225 148.719,159.25 149.2805,159.25 C149.48375,159.25 149.75675,159.3505 149.8875,159.4735 C150.018,159.5965 151.10125,159.99125 152.29425,160.351 C153.4875,160.71075 155.45625,161.15975 156.66925,161.349 C157.8825,161.53825 160.00725,161.706 161.391,161.7215 C162.77475,161.73725 165.168,161.58375 166.7095,161.38025 Z",
  toneSlash: "M155.1205,54.72475 C154.4355,54.161 151.93425,51.812 149.5625,49.505 C146.0225,46.06175 145.25,45.186 145.25,44.61625 C145.25,44.044 146.42075,42.7365 151.93675,37.14875 C164.2605,24.66475 169.049,19.9235 180.75275,8.6175 C188.36475,1.26425 189.224,0.5 189.88125,0.5 C190.23125,0.5 190.823,0.6955 191.19625,0.9345 C191.5695,1.1735 192.8875,2.33275 194.125,3.51075 C195.3625,4.6885 197.10425,6.32125 197.9955,7.13875 C198.887,7.95625 200.20525,9.2095 200.925,9.92375 C201.64475,10.63825 202.308,11.51875 202.39875,11.8805 C202.4965,12.26975 202.42325,12.80325 202.2195,13.1865 C202.03,13.54275 197.825,17.9385 192.875,22.95475 C187.925,27.971 181.5125,34.402 178.625,37.24575 C175.7375,40.0895 172.08125,43.5875 170.5,45.01925 C168.91875,46.45075 165.9595,49.25 163.924,51.24 C161.88825,53.22975 159.9195,55.05775 159.549,55.30225 C159.12975,55.57875 158.401,55.74725 157.6205,55.74825 C156.5195,55.74975 156.21325,55.6245 155.1205,54.72475 Z",
};

const rootSpring = { type: /** @type {const} */ ('spring'), stiffness: 320, damping: 22, mass: 0.72 };
const hoverBodySpring = { type: /** @type {const} */ ('spring'), stiffness: 360, damping: 18, mass: 0.7 };
const hoverAntennaSpring = { type: /** @type {const} */ ('spring'), stiffness: 300, damping: 14, mass: 0.72 };
const dragTiltSpring = { type: /** @type {const} */ ('spring'), stiffness: 420, damping: 22, mass: 0.58 };
const dragAntennaSpring = { type: /** @type {const} */ ('spring'), stiffness: 210, damping: 14, mass: 0.85 };
const eyeMorphTransition = { type: /** @type {const} */ ('spring'), stiffness: 400, damping: 24, mass: 0.6 };
const doneEase = /** @type {[number, number, number, number]} */ ([0.2, 0.8, 0.2, 1]);

// 3 层独立惯性弹簧：瞳孔跟手最快 → 脸部重心居中 → 天线晚半拍反向惯性轻摆
export const AVATAR_LOOK_SPRINGS = Object.freeze({
  eye: Object.freeze({ stiffness: 360, damping: 24, mass: 0.45 }),
  face: Object.freeze({ stiffness: 240, damping: 23, mass: 0.72 }),
  antenna: Object.freeze({ stiffness: 135, damping: 12, mass: 1.05 }),
});

export const AVATAR_LOOK_RADIUS_PX = 180;
const AVATAR_EYE_LOOK_X_SVG = 19;
const AVATAR_EYE_LOOK_Y_SVG = 18;
const AVATAR_CATCHLIGHT_PARALLAX_X = 2.6;
const AVATAR_CATCHLIGHT_PARALLAX_Y = 2.2;
const AVATAR_FACE_LOOK_X_SVG = 10.5;
const AVATAR_FACE_LOOK_Y_SVG = 8.5;
const AVATAR_FACE_LOOK_ROTATE_DEG = 4.5;
const AVATAR_ANTENNA_LAG_X_SVG = -7.5;
const AVATAR_ANTENNA_LAG_Y_SVG = -4;
const AVATAR_ANTENNA_LAG_ROTATE_DEG = -12.5;

/**
 * 统一 4 段闭合三次贝塞尔眼部路径（同命令结构、同顺时针顶点绕向，供 Motion 原生丝滑路径插值变形，杜绝生硬 scaleY 压扁）：
 * - round：待机/工作/等你拍板 丰润亮瞳
 * - blink：自然柔弧闭眼睑（微翘睫弧，绝非生硬扁片）
 * - crescent：悬停/蓄力 饱满弯月开心笑眼弧线
 * - excited：拖动中 专注兴奋大眼
 * - happy：完工态 灵动 ^ ^ 开心笑眼
 */
export const AVATAR_EYE_PATHS = /** @type {Record<string, any>} */ (Object.freeze({
  round: 'M 0 -12.5 C 6.9 -12.5 12.5 -6.9 12.5 0 C 12.5 6.9 6.9 12.5 0 12.5 C -6.9 12.5 -12.5 6.9 -12.5 0 C -12.5 -6.9 -6.9 -12.5 0 -12.5 Z',
  blink: 'M 0 2.5 C 7 2.5 14 1.2 16 -0.5 C 14 4.2 7 6.2 0 6.2 C -7 6.2 -14 4.2 -16 -0.5 C -14 1.2 -7 2.5 0 2.5 Z',
  crescent: 'M 0 -13 C 10.5 -13 18.5 -5 19.5 5.5 C 16.5 9.2 9.5 -4.2 0 -4.2 C -9.5 -4.2 -16.5 9.2 -19.5 5.5 C -18.5 -5 -10.5 -13 0 -13 Z',
  excited: 'M 0 -15.5 C 8 -15.5 14.5 -8.56 14.5 0 C 14.5 8.56 8 15.5 0 15.5 C -8 15.5 -14.5 8.56 -14.5 0 C -14.5 -8.56 -8 -15.5 0 -15.5 Z',
  happy: 'M 0 -15 C 6.5 -15 15 -2.5 19.5 7 C 15.5 10.2 7.2 -4.8 0 -4.8 C -7.2 -4.8 -15.5 10.2 -19.5 7 C -15 -2.5 -6.5 -15 0 -15 Z',
}));

const IDLE_BLINK_SEQUENCE = Object.freeze([
  { waitMs: 2600, blinks: 1 },
  { waitMs: 3600, blinks: 2 },
  { waitMs: 3100, blinks: 1 },
]);
const BLINK_CLOSE_MS = 115;
const BLINK_GAP_MS = 135;
const blinkMorphTransition = { duration: 0.11, ease: /** @type {[number, number, number, number]} */ ([0.4, 0, 0.2, 1]) };

export const AVATAR_STATUSES = Object.freeze(['idle', 'hover', 'dragging', 'working', 'needs-you', 'done', 'voice-ready', 'voice-recording']);
const AVATAR_VOICE_BAR_WIDTH = 24;
const AVATAR_VOICE_BAR_GAP = 15;
const AVATAR_VOICE_MAX_HEIGHT = 176;
const AVATAR_VOICE_CENTER_X = 113.5;
const AVATAR_VOICE_CENTER_Y = 111.5;
const AVATAR_VOICE_ACCENT_FILL = 'var(--colors-inspect)';
const AVATAR_FACE_HIDDEN_ANIMATE = { opacity: 0, scale: 0.42 };
const AVATAR_FACE_SHOWN_ANIMATE = { opacity: 1, scale: 1 };

const AVATAR_STATUS_SET = new Set(AVATAR_STATUSES);

function normalizeAvatarStatus(/** @type {any} */ status) {
  return typeof status === 'string' && AVATAR_STATUS_SET.has(status) ? status : 'idle';
}

function resolveStaticEyeShape(/** @type {any} */ status) {
  if (status === 'hover') return 'crescent';
  if (status === 'dragging') return 'excited';
  if (status === 'done') return 'happy';
  return 'round';
}

/**
 * 计算鼠标相对悬浮球中心的归一化视线追随向量（[-1, 1]）：
 * - 默认感知半径 180px，超出半径或减敏模式下返回 `{ x: 0, y: 0, active: false }`，视线与天线平滑回中。
 */
export function computeAvatarLookOffset(/** @type {any} */ {
  pointer = null,
  center = null,
  radius = AVATAR_LOOK_RADIUS_PX,
  reduced = false,
} = {}) {
  if (reduced || !pointer || !center) return { x: 0, y: 0, active: false };
  const px = Number(pointer.x);
  const py = Number(pointer.y);
  const cx = Number(center.x);
  const cy = Number(center.y);
  const maxR = Number(radius);
  if (![px, py, cx, cy, maxR].every(Number.isFinite) || maxR <= 0) {
    return { x: 0, y: 0, active: false };
  }
  const dx = px - cx;
  const dy = py - cy;
  const dist = Math.hypot(dx, dy);
  if (dist > maxR) return { x: 0, y: 0, active: false };
  if (dist < 0.5) return { x: 0, y: 0, active: true };
  const ramp = Math.min(maxR, 76);
  const mag = Math.min(1, dist / ramp);
  const nx = Math.max(-1, Math.min(1, (dx / dist) * mag));
  const ny = Math.max(-1, Math.min(1, (dy / dist) * mag));
  return {
    x: Math.round(nx * 1000) / 1000,
    y: Math.round(ny * 1000) / 1000,
    active: true,
  };
}

/** @public */
export const computeMiyooLookOffset = computeAvatarLookOffset;

/**
 * 解析不同工作状态下的 MiYoo 形象 8 态分层动效参数（含 6 态 IP 表情与 2 态原生声纹竖条变形）。
 */
export function resolveMiyooAvatarMotion(status = 'idle', /** @type {any} */ { breathing = true, reduced = false, dragTilt = 0, voiceLevels = null } = {}) {
  const normalizedStatus = normalizeAvatarStatus(status);
  const isStatic = Boolean(reduced);
  const shouldBreathe = Boolean(breathing && !isStatic);
  const eyeShape = resolveStaticEyeShape(normalizedStatus);
  const isOpenEye = eyeShape === 'round' || eyeShape === 'excited';
  const isVoiceStatus = normalizedStatus === 'voice-ready' || normalizedStatus === 'voice-recording';
  const voiceBars = isVoiceStatus
    ? computeVoiceBars({
      barCount: 5,
      mode: normalizedStatus === 'voice-ready' ? 'ready' : 'recording',
      levels: voiceLevels,
      minHeight: AVATAR_VOICE_BAR_WIDTH,
      maxHeight: AVATAR_VOICE_MAX_HEIGHT,
      barWidth: AVATAR_VOICE_BAR_WIDTH,
      reduced: isStatic,
    })
    : null;

  if (isStatic) {
    return {
      status: normalizedStatus,
      eyeShape,
      showCatchlight: isOpenEye,
      showSparkle: false,
      showVoiceBars: isVoiceStatus,
      voiceBarsMode: voiceBars?.mode ?? null,
      voiceBars,
      faceAnimate: isVoiceStatus ? AVATAR_FACE_HIDDEN_ANIMATE : AVATAR_FACE_SHOWN_ANIMATE,
      faceTransition: { duration: 0 },
      isStatic: true,
      shouldBreathe: false,
      rootHover: undefined,
      rootTap: undefined,
      rootTransition: { duration: 0 },
      bodyAnimate: { y: 0, scaleX: 1, scaleY: 1, rotate: 0 },
      bodyTransition: { duration: 0 },
      eyePathAnimate: AVATAR_EYE_PATHS[eyeShape] ?? AVATAR_EYE_PATHS.round,
      eyePathTransition: { duration: 0 },
      blinkSchedule: null,
      eyeAnimate: { x: 0, y: 0, opacity: 1 },
      eyeTransition: { duration: 0 },
      idleGlanceAnimate: null,
      idleGlanceTransition: { duration: 0 },
      catchlightAnimate: { opacity: isOpenEye ? 1 : 0, scale: isOpenEye ? 1 : 0 },
      catchlightTransition: { duration: 0 },
      slashAnimate: { opacity: 1, x: 0, y: 0, rotate: 0, scaleX: 1, scaleY: 1 },
      slashTransition: { duration: 0 },
      antennaTipAnimate: null,
      antennaTipTransition: { duration: 0 },
      glowAnimate: null,
      glowTransition: { duration: 0 },
    };
  }

  const base = {
    status: normalizedStatus,
    eyeShape,
    showCatchlight: isOpenEye,
    showSparkle: false,
    showVoiceBars: false,
    voiceBarsMode: null,
    voiceBars: null,
    faceAnimate: AVATAR_FACE_SHOWN_ANIMATE,
    faceTransition: VOICE_BAR_TRANSITIONS.morphIn,
    isStatic: false,
    shouldBreathe,
    rootHover: { scale: 1.08, rotate: -2 },
    rootTap: { scale: 0.94 },
    rootTransition: rootSpring,
    eyePathAnimate: AVATAR_EYE_PATHS[eyeShape] ?? AVATAR_EYE_PATHS.round,
    eyePathTransition: eyeMorphTransition,
    blinkSchedule: null,
    idleGlanceAnimate: null,
    idleGlanceTransition: { duration: 0 },
    catchlightAnimate: { opacity: isOpenEye ? 1 : 0, scale: isOpenEye ? 1 : 0 },
    catchlightTransition: eyeMorphTransition,
    antennaTipAnimate: null,
    antennaTipTransition: { duration: 0 },
    glowAnimate: null,
    glowTransition: { duration: 0 },
  };

  switch (normalizedStatus) {
    case 'voice-ready':
    case 'voice-recording':
      return {
        ...base,
        showVoiceBars: true,
        voiceBarsMode: voiceBars?.mode ?? (normalizedStatus === 'voice-ready' ? 'ready' : 'silent'),
        voiceBars,
        faceAnimate: AVATAR_FACE_HIDDEN_ANIMATE,
        bodyAnimate: { y: 0, scaleX: 1, scaleY: 1, rotate: 0 },
        bodyTransition: VOICE_BAR_TRANSITIONS.morphIn,
        eyeAnimate: { x: 0, y: 0, opacity: 1 },
        eyeTransition: VOICE_BAR_TRANSITIONS.morphIn,
        slashAnimate: { opacity: 1, x: 0, y: 0, rotate: 0, scaleX: 1, scaleY: 1 },
        slashTransition: VOICE_BAR_TRANSITIONS.morphIn,
      };

    case 'hover':
      return {
        ...base,
        eyeShape: 'crescent',
        showCatchlight: false,
        eyePathAnimate: AVATAR_EYE_PATHS.crescent,
        bodyAnimate: { y: -6, scaleX: 1.045, scaleY: 1.065, rotate: -3.5 },
        bodyTransition: hoverBodySpring,
        eyeAnimate: { x: 0, y: -1.5, opacity: 1 },
        eyeTransition: eyeMorphTransition,
        catchlightAnimate: { opacity: 0, scale: 0 },
        slashAnimate: { opacity: 1, x: 1.5, y: -7.5, rotate: 11, scaleX: 1.08, scaleY: 1.12 },
        slashTransition: hoverAntennaSpring,
      };

    case 'dragging': {
      const clampedTilt = Math.max(-18, Math.min(18, Number(dragTilt) || 0));
      const stretch = Math.round(Math.min(0.11, Math.abs(clampedTilt) * 0.006) * 1000) / 1000;
      const squash = Math.round((1 - stretch * 0.68) * 1000) / 1000;
      return {
        ...base,
        eyeShape: 'excited',
        showCatchlight: true,
        showSparkle: true,
        rootHover: undefined,
        rootTap: undefined,
        eyePathAnimate: AVATAR_EYE_PATHS.excited,
        bodyAnimate: { y: -2, scaleX: Math.round((1 + stretch) * 1000) / 1000, scaleY: squash, rotate: clampedTilt },
        bodyTransition: dragTiltSpring,
        eyeAnimate: { x: Math.round(clampedTilt * 0.28 * 10) / 10, y: -1, opacity: 1 },
        eyeTransition: dragTiltSpring,
        catchlightAnimate: { opacity: 1, scale: 1.16 },
        slashAnimate: {
          opacity: 1,
          x: Math.round(clampedTilt * -0.42 * 10) / 10,
          y: -4.5,
          rotate: Math.round(clampedTilt * -0.78 * 10) / 10,
          scaleX: 1.06,
          scaleY: 1.12,
        },
        slashTransition: dragAntennaSpring,
      };
    }

    case 'working':
      return {
        ...base,
        eyeShape: 'round',
        showCatchlight: true,
        eyePathAnimate: AVATAR_EYE_PATHS.round,
        bodyAnimate: {
          y: [0, -6.5, 1, -3.5, 0],
          scaleX: [1, 0.972, 1.03, 0.988, 1],
          scaleY: [1, 1.034, 0.972, 1.016, 1],
          rotate: [-2.2, 2.4, -1.2, 1.8, -2.2],
        },
        bodyTransition: { duration: 1.25, repeat: Infinity, ease: 'easeInOut' },
        eyeAnimate: { x: [-11, 11, 6, -11], y: [-2, -2, 2.5, -2], opacity: 1 },
        eyeTransition: { duration: 1.55, repeat: Infinity, ease: 'easeInOut' },
        catchlightAnimate: { opacity: [0.88, 1, 0.88], scale: [0.96, 1.12, 0.96] },
        catchlightTransition: { duration: 1.1, repeat: Infinity, ease: 'easeInOut' },
        slashAnimate: {
          opacity: [0.68, 1, 0.68],
          x: [-2, 3, -2],
          y: [0, -5.5, 0],
          rotate: [-5, 8.5, -5],
          scaleX: [0.95, 1.12, 0.95],
          scaleY: [0.95, 1.14, 0.95],
        },
        slashTransition: { duration: 0.95, repeat: Infinity, ease: 'easeInOut' },
        antennaTipAnimate: { opacity: [0.22, 1, 0.22], scale: [0.65, 1.55, 0.65] },
        antennaTipTransition: { duration: 0.95, repeat: Infinity, ease: 'easeInOut' },
        glowAnimate: { opacity: [0.06, 0.22, 0.06], scale: [0.92, 1.08, 0.92] },
        glowTransition: { duration: 1.4, repeat: Infinity, ease: 'easeInOut' },
      };

    case 'needs-you':
      return {
        ...base,
        eyeShape: 'round',
        showCatchlight: true,
        showSparkle: true,
        eyePathAnimate: AVATAR_EYE_PATHS.round,
        bodyAnimate: {
          y: [0, -6.5, -4, -2, 0],
          scaleX: [1, 0.975, 1.022, 1.01, 1],
          scaleY: [1, 1.03, 0.982, 0.992, 1],
          rotate: [0, -9, -7, 5, 0],
        },
        bodyTransition: { duration: 1.85, repeat: Infinity, repeatDelay: 0.65, ease: 'easeInOut' },
        eyeAnimate: { x: [0, -2.5, -2.5, 2, 0], y: [0, -2, -2, 0, 0], opacity: 1 },
        eyeTransition: { duration: 1.85, repeat: Infinity, repeatDelay: 0.65, ease: 'easeInOut' },
        catchlightAnimate: { opacity: [0.85, 1, 0.42, 1, 0.85], scale: [1, 1.48, 0.72, 1.38, 1] },
        catchlightTransition: { duration: 1.3, repeat: Infinity, ease: 'easeInOut' },
        slashAnimate: {
          opacity: [0.75, 1, 0.88, 0.75],
          x: [0, -2.5, 1.5, 0],
          y: [0, -5, -2, 0],
          rotate: [0, -10, 6, 0],
          scaleX: [0.96, 1.1, 1.02, 0.96],
          scaleY: [0.96, 1.12, 1.02, 0.96],
        },
        slashTransition: { duration: 1.85, repeat: Infinity, repeatDelay: 0.65, ease: 'easeInOut' },
      };

    case 'done':
      return {
        ...base,
        eyeShape: 'happy',
        showCatchlight: false,
        eyePathAnimate: AVATAR_EYE_PATHS.happy,
        bodyAnimate: {
          y: [0, 3.5, -12, 2.5, 0],
          scaleX: [1, 1.09, 0.93, 1.07, 1],
          scaleY: [1, 0.91, 1.1, 0.94, 1],
          rotate: [0, -2, -4, 3, 0],
        },
        bodyTransition: { duration: 0.68, times: [0, 0.16, 0.46, 0.76, 1], ease: doneEase },
        eyeAnimate: { x: 0, y: [0, 1.5, -3.5, 1, 0], opacity: 1 },
        eyeTransition: { duration: 0.68, times: [0, 0.16, 0.46, 0.76, 1], ease: doneEase },
        catchlightAnimate: { opacity: 0, scale: 0 },
        slashAnimate: {
          opacity: [0.85, 1, 1, 1, 1],
          x: [0, -1, 3, -1, 0],
          y: [0, 1.5, -6, 1, 0],
          rotate: [0, -4, 14, -6, 0],
          scaleX: [1, 1.04, 1.15, 0.98, 1],
          scaleY: [1, 0.96, 1.18, 0.98, 1],
        },
        slashTransition: { duration: 0.68, times: [0, 0.16, 0.46, 0.76, 1], ease: doneEase },
      };

    case 'idle':
    default:
      if (!shouldBreathe) {
        return {
          ...base,
          eyeShape: 'round',
          showCatchlight: true,
          eyePathAnimate: AVATAR_EYE_PATHS.round,
          bodyAnimate: { y: 0, scaleX: 1, scaleY: 1, rotate: 0 },
          bodyTransition: { duration: 0 },
          eyeAnimate: { x: 0, y: 0, opacity: 1 },
          eyeTransition: { duration: 0 },
          catchlightAnimate: { opacity: 1, scale: 1 },
          catchlightTransition: { duration: 0 },
          slashAnimate: { opacity: 1, x: 0, y: 0, rotate: 0, scaleX: 1, scaleY: 1 },
          slashTransition: { duration: 0 },
        };
      }
      return {
        ...base,
        eyeShape: 'round',
        showCatchlight: true,
        // 体积守恒微果冻呼吸（scaleX × scaleY ≈ 1）
        bodyAnimate: {
          y: [0, -5.5, 1.2, 0],
          scaleX: [1, 1.028, 0.986, 1],
          scaleY: [1, 0.974, 1.016, 1],
          rotate: [0, -0.8, 0.6, 0],
        },
        bodyTransition: { duration: 3.6, repeat: Infinity, ease: 'easeInOut' },
        // 自然不规则单+双眨眼（由单值 SVG 路径连续弹簧变形驱动，hover⇄idle 零跳帧且绝不压扁圆点）
        eyePathAnimate: AVATAR_EYE_PATHS.round,
        eyePathTransition: eyeMorphTransition,
        blinkSchedule: IDLE_BLINK_SEQUENCE,
        eyeAnimate: { x: 0, y: 0, opacity: 1 },
        eyeTransition: { duration: 0.2, ease: doneEase },
        // 偶尔轻量左右微张望（无鼠标追随时生效）
        idleGlanceAnimate: { x: [0, 0, -6.5, -6.5, 0, 0, 7, 7, 0], y: [0, 0, -1.2, -1.2, 0, 0, 0.8, 0.8, 0] },
        idleGlanceTransition: { duration: 8.8, times: [0, 0.22, 0.28, 0.38, 0.44, 0.68, 0.74, 0.84, 0.92], repeat: Infinity, ease: 'easeInOut' },
        catchlightAnimate: { opacity: 1, scale: 1 },
        catchlightTransition: eyeMorphTransition,
        slashAnimate: {
          opacity: [0.88, 1, 0.92, 0.88],
          x: [-1, 1.5, -0.5, -1],
          y: [0, -3.5, 1, 0],
          rotate: [-3.5, 4.5, -2, -3.5],
          scaleX: [1, 1.03, 0.99, 1],
          scaleY: [1, 1.03, 0.99, 1],
        },
        slashTransition: { duration: 3.6, repeat: Infinity, ease: 'easeInOut', delay: 0.28 },
      };
  }
}

/**
 * MiYoo 品牌 IP 活人感分级动效形象（保留圆润胶囊脸 + 双眼 + 斜杠天线品牌辨识度）：
 * - 5 层独立运动部件（环境光晕 / 胶囊脸重心 / 左眼瞳孔+高光 / 右眼瞳孔+高光 / 滞后惯性斜杠天线）；
 * - 180px 视线追随：瞳孔+高光微移（±3.5px）、脸部微倾、斜杠天线晚半拍反向惯性轻摆；
 * - 6 态全 SVG 贝塞尔路径变形（idle 体积守恒果冻呼吸+不规则双眨眼+微张望 / hover 弯月笑眼 / dragging 果冻拉伸+松手 Q 弹回正 / working 扫视+天线顶端脉冲 / needs-you 歪头+高光闪烁 / done ^ ^ 笑眼轻跳）；
 * - 严格遵守 prefers-reduced-motion 静态降级。
 */
export function MiyooAvatar(/** @type {any} */ {
  size = 24,
  theme = null,
  breathing = true,
  status = 'idle',
  lookOffset = null,
  dragTilt = 0,
  settleBlinkNonce = 0,
  voiceLevels = null,
  className = '',
  label = 'MiYoo',
}) {
  const uid = useId();
  const leftClipId = `${uid}-eye-l`;
  const rightClipId = `${uid}-eye-r`;

  const prefersReduced = Boolean(useReducedMotion());
  const [selfHovered, setSelfHovered] = useState(false);
  useEffect(() => {
    if (status !== 'voice-ready' && selfHovered) setSelfHovered(false);
  }, [status, selfHovered]);
  const effectiveStatus = status === 'voice-ready' && selfHovered ? 'hover' : status;
  const stateMotion = /** @type {any} */ (resolveMiyooAvatarMotion(effectiveStatus, { breathing, reduced: prefersReduced, dragTilt, voiceLevels }));
  const palette = theme && grayscaleTokens[theme] ? grayscaleTokens[theme] : null;
  const bodyFill = palette ? palette.g5 : 'var(--miyoo-avatar-g5, #3D3342)';
  const holeFill = palette ? palette.hole : 'var(--miyoo-avatar-hole, #FAF8F5)';
  const eyeFill = bodyFill;
  const slashFill = bodyFill;
  const energyFill = 'var(--colors-inspect, #9533EC)';

  const canTrackLook = !prefersReduced && !stateMotion.showVoiceBars && stateMotion.status !== 'working' && stateMotion.status !== 'done';
  const rawLookX = canTrackLook && Number.isFinite(lookOffset?.x) ? Math.max(-1, Math.min(1, lookOffset.x)) : 0;
  const rawLookY = canTrackLook && Number.isFinite(lookOffset?.y) ? Math.max(-1, Math.min(1, lookOffset.y)) : 0;
  const hasLook = Boolean(canTrackLook && (Math.abs(rawLookX) > 0.01 || Math.abs(rawLookY) > 0.01));

  const lookXValue = useMotionValue(0);
  const lookYValue = useMotionValue(0);

  // 1) 瞳孔与高光跟手弹簧（最快）
  const smoothEyeX = useSpring(lookXValue, AVATAR_LOOK_SPRINGS.eye);
  const smoothEyeY = useSpring(lookYValue, AVATAR_LOOK_SPRINGS.eye);
  const leftPupilX = useTransform(smoothEyeX, v => v * AVATAR_EYE_LOOK_X_SVG);
  const leftPupilY = useTransform(smoothEyeY, v => v * AVATAR_EYE_LOOK_Y_SVG);
  const rightPupilX = useTransform(smoothEyeX, v => v * AVATAR_EYE_LOOK_X_SVG * 0.94);
  const rightPupilY = useTransform(smoothEyeY, v => v * AVATAR_EYE_LOOK_Y_SVG * 0.94);
  const catchlightX = useTransform(smoothEyeX, v => v * AVATAR_CATCHLIGHT_PARALLAX_X);
  const catchlightY = useTransform(smoothEyeY, v => v * AVATAR_CATCHLIGHT_PARALLAX_Y);

  // 2) 脸部重心弹簧（中速）
  const smoothFaceX = useSpring(lookXValue, AVATAR_LOOK_SPRINGS.face);
  const smoothFaceY = useSpring(lookYValue, AVATAR_LOOK_SPRINGS.face);
  const faceLeanX = useTransform(smoothFaceX, v => v * AVATAR_FACE_LOOK_X_SVG);
  const faceLeanY = useTransform(smoothFaceY, v => v * AVATAR_FACE_LOOK_Y_SVG);
  const faceLeanRotate = useTransform(smoothFaceX, v => v * AVATAR_FACE_LOOK_ROTATE_DEG);

  // 3) 斜杠天线次级惯性弹簧（晚半拍反向轻摆）
  const smoothAntennaX = useSpring(lookXValue, AVATAR_LOOK_SPRINGS.antenna);
  const smoothAntennaY = useSpring(lookYValue, AVATAR_LOOK_SPRINGS.antenna);
  const antennaLagX = useTransform(smoothAntennaX, v => v * AVATAR_ANTENNA_LAG_X_SVG);
  const antennaLagY = useTransform([smoothAntennaX, smoothAntennaY], (/** @type {any} */ [lx, ly]) => ly * AVATAR_ANTENNA_LAG_Y_SVG - Math.abs(lx) * 3.5);
  const antennaLagRotate = useTransform(smoothAntennaX, v => v * AVATAR_ANTENNA_LAG_ROTATE_DEG);

  useEffect(() => {
    if (prefersReduced) {
      lookXValue.jump(0);
      lookYValue.jump(0);
      return;
    }
    lookXValue.set(rawLookX);
    lookYValue.set(rawLookY);
  }, [rawLookX, rawLookY, prefersReduced, lookXValue, lookYValue]);

  const [idleBlinking, setIdleBlinking] = useState(false);
  useEffect(() => {
    const schedule = stateMotion.blinkSchedule;
    if (prefersReduced || !schedule || !schedule.length) {
      setIdleBlinking(false);
      return undefined;
    }
    let cancelled = false;
    let stepIdx = 0;
    let timerId = /** @type {any} */ (null);
    const runBlinkCycle = (/** @type {any} */ remaining) => {
      if (cancelled) return;
      setIdleBlinking(true);
      timerId = setTimeout(() => {
        if (cancelled) return;
        setIdleBlinking(false);
        if (remaining > 1) {
          timerId = setTimeout(() => runBlinkCycle(remaining - 1), BLINK_GAP_MS);
        } else {
          scheduleNext();
        }
      }, BLINK_CLOSE_MS);
    };
    const scheduleNext = () => {
      if (cancelled) return;
      const step = schedule[stepIdx % schedule.length];
      stepIdx += 1;
      timerId = setTimeout(() => runBlinkCycle(step.blinks), step.waitMs);
    };
    scheduleNext();
    return () => {
      cancelled = true;
      clearTimeout(timerId);
    };
  }, [prefersReduced, stateMotion.blinkSchedule]);

  const [settlingBlink, setSettlingBlink] = useState(false);
  const lastBlinkNonceRef = useRef(settleBlinkNonce);
  useEffect(() => {
    if (prefersReduced || !settleBlinkNonce || settleBlinkNonce === lastBlinkNonceRef.current) {
      lastBlinkNonceRef.current = settleBlinkNonce;
      return undefined;
    }
    lastBlinkNonceRef.current = settleBlinkNonce;
    setSettlingBlink(true);
    const timer = setTimeout(() => setSettlingBlink(false), 380);
    return () => clearTimeout(timer);
  }, [settleBlinkNonce, prefersReduced]);

  const baseEyePath = AVATAR_EYE_PATHS[stateMotion.eyeShape] ?? AVATAR_EYE_PATHS.round;
  const isBlinkingNow = Boolean(!prefersReduced && (idleBlinking || settlingBlink));
  const activeEyePathAnimate = settlingBlink && !prefersReduced
    ? [baseEyePath, AVATAR_EYE_PATHS.blink, baseEyePath]
    : idleBlinking && !prefersReduced
      ? AVATAR_EYE_PATHS.blink
      : stateMotion.eyePathAnimate;
  const activeEyePathTransition = settlingBlink && !prefersReduced
    ? { duration: 0.24, times: [0, 0.45, 1], ease: 'easeInOut' }
    : idleBlinking && !prefersReduced
      ? blinkMorphTransition
      : stateMotion.eyePathTransition;

  const eyeMotionAnimate = prefersReduced
    ? stateMotion.eyeAnimate
    : { d: activeEyePathAnimate, ...stateMotion.eyeAnimate };
  const eyeMotionTransition = prefersReduced
    ? { duration: 0 }
    : { ...stateMotion.eyeTransition, d: activeEyePathTransition };

  const activeCatchlightAnimate = settlingBlink && !prefersReduced
    ? { opacity: [1, 0, 1], scale: [1, 0.15, 1] }
    : isBlinkingNow
      ? { opacity: 0, scale: 0.15 }
      : stateMotion.catchlightAnimate;
  const activeCatchlightTransition = /** @type {any} */ (settlingBlink && !prefersReduced
    ? { duration: 0.24, times: [0, 0.45, 1], ease: 'easeInOut' }
    : isBlinkingNow
      ? blinkMorphTransition
      : stateMotion.catchlightTransition);

  const useIdleGlance = Boolean(!prefersReduced && !hasLook && stateMotion.idleGlanceAnimate);

  const renderEyeUnit = (/** @type {any} */ side, /** @type {any} */ tx, /** @type {any} */ ty, /** @type {any} */ eyeScale, /** @type {any} */ clipId, /** @type {any} */ px, /** @type {any} */ py) => (
    <g clipPath={`url(#${clipId})`} data-miyoo-layer={`eye-${side}`}>
      <g transform={eyeScale ? `translate(${tx}, ${ty}) scale(${eyeScale})` : `translate(${tx}, ${ty})`}>
        <motion.g
          style={prefersReduced ? { transformOrigin: '0px 0px' } : { transformOrigin: '0px 0px', x: px, y: py }}
        >
          <motion.g
            style={{ transformOrigin: '0px 0px' }}
            animate={useIdleGlance ? stateMotion.idleGlanceAnimate : { x: 0, y: 0 }}
            transition={useIdleGlance ? stateMotion.idleGlanceTransition : { duration: 0.18, ease: doneEase }}
          >
            <motion.path
              d={baseEyePath}
              fill={eyeFill}
              data-miyoo-eye={side}
              style={{ transformOrigin: '0px 0px' }}
              animate={eyeMotionAnimate}
              transition={eyeMotionTransition}
            />
            {stateMotion.showCatchlight && (
              <motion.g
                style={prefersReduced ? { transformOrigin: '-4.2px -4.6px' } : { transformOrigin: '-4.2px -4.6px', x: catchlightX, y: catchlightY }}
              >
                <motion.g
                  style={{ transformOrigin: '-4.2px -4.6px' }}
                  animate={activeCatchlightAnimate}
                  transition={activeCatchlightTransition}
                >
                  <circle
                    cx={-4.2}
                    cy={-4.6}
                    r={3.6}
                    fill={holeFill}
                    data-miyoo-eye-catchlight={side}
                  />
                  {stateMotion.showSparkle && (
                    <circle
                      cx={4.2}
                      cy={4.2}
                      r={1.7}
                      fill={holeFill}
                      opacity={0.78}
                      data-miyoo-eye-sparkle={side}
                    />
                  )}
                </motion.g>
              </motion.g>
            )}
          </motion.g>
        </motion.g>
      </g>
    </g>
  );

  return (
    <motion.svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="-8 -10 243 243"
      className={['miyoo-avatar', className].filter(Boolean).join(' ')}
      style={{ overflow: 'visible' }}
      role="img"
      aria-label={label}
      data-miyoo-avatar=""
      data-breathing={stateMotion.shouldBreathe ? 'true' : 'false'}
      data-status={stateMotion.status}
      data-voice-mode={stateMotion.voiceBarsMode || undefined}
      data-voice-bars={stateMotion.showVoiceBars ? 'true' : undefined}
      data-eye-expression={stateMotion.eyeShape}
      data-look-active={hasLook ? 'true' : 'false'}
      whileHover={stateMotion.rootHover}
      whileTap={stateMotion.rootTap}
      onHoverStart={status === 'voice-ready' ? () => setSelfHovered(true) : undefined}
      onHoverEnd={status === 'voice-ready' ? () => setSelfHovered(false) : undefined}
      transition={stateMotion.rootTransition}
    >
      <defs>
        <clipPath id={leftClipId}>
          <path d={markPaths.viewportLeft} />
        </clipPath>
        <clipPath id={rightClipId}>
          <path d={markPaths.viewportRight} />
        </clipPath>
      </defs>

      {stateMotion.glowAnimate && (
        <motion.circle
          cx={113}
          cy={142}
          r={106}
          fill={slashFill}
          data-miyoo-avatar-glow=""
          style={{ transformOrigin: '113px 142px' }}
          animate={stateMotion.glowAnimate}
          transition={stateMotion.glowTransition}
        />
      )}

      {/* 脸部重心追随层（纯 MotionValue 弹簧，不与 animate 抢通道；语音态缩退让位给原生 5 柱声纹） */}
      <motion.g
        style={{ transformOrigin: '113.5px 111.5px', pointerEvents: stateMotion.showVoiceBars ? 'none' : undefined }}
        initial={false}
        animate={stateMotion.faceAnimate}
        transition={stateMotion.faceTransition}
        aria-hidden={stateMotion.showVoiceBars ? 'true' : undefined}
      >
      <motion.g
        data-miyoo-layer="face"
        style={prefersReduced ? { transformOrigin: '113px 145px' } : { transformOrigin: '113px 145px', x: faceLeanX, y: faceLeanY, rotate: faceLeanRotate }}
      >
        {/* 松手 Q 弹果冻回正层 */}
        <motion.g
          style={{ transformOrigin: '113px 145px' }}
          animate={settlingBlink && !prefersReduced
            ? { scaleX: [1, 1.14, 0.91, 1.04, 1], scaleY: [1, 0.87, 1.1, 0.96, 1], y: [0, 7, -4.5, 1.5, 0] }
            : { scaleX: 1, scaleY: 1, y: 0 }}
          transition={settlingBlink && !prefersReduced
            ? { duration: 0.36, times: [0, 0.25, 0.55, 0.8, 1], ease: doneEase }
            : { duration: 0.14 }}
        >
          <motion.g
            style={{ transformOrigin: '113px 145px' }}
            animate={stateMotion.bodyAnimate}
            transition={stateMotion.bodyTransition}
          >
            <path d={markPaths.viewportLeft} fill={holeFill} />
            <path d={markPaths.viewportRight} fill={holeFill} />
            <path
              fillRule="evenodd"
              clipRule="evenodd"
              d={markPaths.capsuleCompound}
              fill={bodyFill}
            />

            {renderEyeUnit('left', 82, 154, null, leftClipId, leftPupilX, leftPupilY)}
            {renderEyeUnit('right', 164, 127, 0.95, rightClipId, rightPupilX, rightPupilY)}

            {/* 斜杠天线独立次级运动层：外层晚半拍反向惯性弹簧，内层状态/回弹动效与顶端能量高光脉冲 */}
            <motion.g
              data-miyoo-layer="antenna"
              style={prefersReduced
                ? { transformOrigin: '158px 54px' }
                : { transformOrigin: '158px 54px', x: antennaLagX, y: antennaLagY, rotate: antennaLagRotate }}
            >
              <motion.g
                style={{ transformOrigin: '158px 54px' }}
                animate={settlingBlink && !prefersReduced ? { rotate: [0, -10, 6, -2, 0] } : { rotate: 0 }}
                transition={settlingBlink && !prefersReduced ? { duration: 0.36, ease: doneEase } : { duration: 0.14 }}
              >
                <motion.g
                  style={{ transformOrigin: '158px 54px' }}
                  animate={stateMotion.slashAnimate}
                  transition={stateMotion.slashTransition}
                >
                  <path d={markPaths.toneSlash} fill={slashFill} />
                  {stateMotion.antennaTipAnimate && (
                    <motion.circle
                      cx={196}
                      cy={8}
                      r={8.5}
                      fill={energyFill}
                      data-miyoo-antenna-pulse=""
                      style={{ transformOrigin: '196px 8px' }}
                      animate={stateMotion.antennaTipAnimate}
                      transition={stateMotion.antennaTipTransition}
                    />
                  )}
                </motion.g>
              </motion.g>
            </motion.g>
          </motion.g>
        </motion.g>
      </motion.g>
      </motion.g>

      <AnimatePresence initial={false}>
        {stateMotion.showVoiceBars && stateMotion.voiceBars && (
          <motion.g
            key="miyoo-voice-bars"
            data-miyoo-layer="voice-bars"
            style={{ transformOrigin: '113.5px 111.5px' }}
            initial={prefersReduced ? false : { opacity: 0, scale: 0.56 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={prefersReduced ? { opacity: 0 } : { opacity: 0, scale: 0.56 }}
            transition={prefersReduced ? VOICE_BAR_TRANSITIONS.reduced : VOICE_BAR_TRANSITIONS.morphIn}
          >
            <VoiceBarRects
              barsModel={stateMotion.voiceBars}
              startX={AVATAR_VOICE_CENTER_X - (5 * AVATAR_VOICE_BAR_WIDTH + 4 * AVATAR_VOICE_BAR_GAP) / 2}
              centerY={AVATAR_VOICE_CENTER_Y}
              gap={AVATAR_VOICE_BAR_GAP}
              inkFill={bodyFill}
              accentFill={AVATAR_VOICE_ACCENT_FILL}
              reduced={prefersReduced}
              dataAttr="data-miyoo-voice-bar"
            />
          </motion.g>
        )}
      </AnimatePresence>
    </motion.svg>
  );
}
